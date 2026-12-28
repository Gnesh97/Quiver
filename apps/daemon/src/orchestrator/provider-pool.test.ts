import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader } from "@acp/core";
import type { ModelTarget, ProviderState, QuotaWindow } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { codexEnv, ProviderPool } from "./provider-pool.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setup(withCodexHomes = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-pool-"));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, "providers.yaml");
  const primaryHome = path.join(dir, "primary");
  const aliasHome = path.join(dir, "alias");
  const otherHome = path.join(dir, "other");
  const codexHome = (home: string) => `, codexHome: ${JSON.stringify(home)}`;
  if (withCodexHomes) {
    fs.mkdirSync(primaryHome);
    fs.mkdirSync(otherHome);
    fs.symlinkSync(primaryHome, aliasHome, "junction");
  }
  const yaml = `version: 1\ndefaultCooldownSec: 60\nmaxHandoffs: 2\nmemberships:\n` +
    `  - { id: m1, adapter: codex-cli, label: M1, binary: codex, priority: 1, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 600, enabled: true${withCodexHomes ? codexHome(primaryHome) : ""} }\n` +
    `  - { id: m2, adapter: claude-code, label: M2, binary: claude, priority: 2, concurrencyLimit: 2, windowLimit: 10, windowDurationSec: 600, enabled: true }\n` +
    (withCodexHomes ?
      `  - { id: alias, adapter: codex-cli, label: Alias, binary: codex, priority: 3, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 600, enabled: true${codexHome(aliasHome)} }\n` +
      `  - { id: other, adapter: codex-cli, label: Other, binary: codex, priority: 4, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 600, enabled: true${codexHome(otherHome)} }\n`
      : "") +
    `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`;
  fs.writeFileSync(cfgPath, yaml);
  const dbPath = path.join(dir, "acp.sqlite");
  const db = openDatabase(dbPath);
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(cfgPath);
  const close = () => {
    db.close();
    loader.close();
  };
  return { pool: new ProviderPool(repo, loader), repo, loader, close, cfgPath, dbPath, yaml, primaryHome, aliasHome, otherHome };
}

const codexTarget: ModelTarget = { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "high" };
const claudeTarget: ModelTarget = { accountId: "m2", model: "claude-haiku-5-5", reasoningEffort: "high" };
const limit: QuotaWindow = { window: "five_hour", observedAt: "2026-09-10T12:00:00.000Z", resetsAt: null,
  status: "exhausted", usedRatio: 1 };

describe("ProviderPool", () => {
  it("selects by priority, skips cooled-down memberships, and supports manual reset", () => {
    const { pool, close } = setup();

    expect(pool.selectMembership()?.id).toBe("m1");
    expect(pool.selectMembership({ adapterFilter: "claude-code" })?.id).toBe("m2");
    expect(pool.selectMembership({ excludeIds: new Set(["m1"]) })?.id).toBe("m2");
    pool.markCooldown("m1", 120, "429 limit");
    expect(pool.selectMembership()?.id).toBe("m2");
    expect(pool.getFallbackOrder("m1")).toEqual(["m2"]);

    pool.resetCooldown("m1");
    expect(pool.selectMembership()?.id).toBe("m1");
    close();
  });

  it("keeps the previous status when a health check only times out", async () => {
    const { pool, close } = setup();
    const probes = ["codex-cli", "claude-code"].map((id) => vi.spyOn(getAdapter(id), "healthCheck"));
    probes.forEach((probe) => probe.mockResolvedValue({ ok: true, version: "1", error: null }));
    await pool.runHealthChecks();
    probes[0]!.mockResolvedValue({ ok: false, version: null, error: "slow", timedOut: true });
    probes[1]!.mockResolvedValue({ ok: false, version: null, error: "missing" });

    const states = await pool.runHealthChecks();
    expect(states.map((state) => [state.membershipId, state.healthStatus])).toEqual([["m1", "healthy"], ["m2", "unavailable"]]);
    probes.forEach((probe) => probe.mockRestore());
    close();
  });

  it("enforces concurrency slots and notifies a late-bound listener", () => {
    const { pool, close } = setup();
    const updates: ProviderState[] = [];
    pool.setOnUpdated((state) => updates.push(state));

    pool.acquireSlot("m1");
    expect(pool.selectMembership()?.id).toBe("m2");
    pool.releaseSlot("m1");
    expect(pool.selectMembership()?.id).toBe("m1");
    expect(updates.map((s) => s.activeRuns)).toEqual([1, 0]);
    close();
  });

  it("gives a slot back when acquiring it fails", () => {
    const { pool, close } = setup();
    pool.setOnUpdated(() => { throw new Error("listener"); });
    expect(() => pool.acquireSlot("m1")).toThrow("listener");
    expect(pool.selectMembership()?.id).toBe("m1");
    close();
  });

  it("skips a membership whose unexpired usage window is exhausted", () => {
    const { pool, close } = setup();
    for (let i = 0; i < 10; i++) {
      pool.acquireSlot("m1");
      pool.releaseSlot("m1");
    }
    expect(pool.selectMembership()?.id).toBe("m2");
    close();
  });

  it("announces a model catalog that a probed CLI version changed, and only then", async () => {
    const { pool, close } = setup();
    const changed = vi.fn();
    pool.setOnCatalogChanged(changed);
    let version = "codex-cli 0.172.0";
    const probes = ["codex-cli", "claude-code"].map((id) => vi.spyOn(getAdapter(id), "healthCheck")
      .mockImplementation(async () => ({ ok: true, version: id === "codex-cli" ? version : "1.0.0", error: null })));
    await pool.runHealthChecks();
    await pool.runHealthChecks();
    expect(changed).toHaveBeenCalledTimes(1);
    version = "codex-cli 0.180.0";
    await pool.runHealthChecks();
    expect(changed).toHaveBeenCalledTimes(2);
    probes.forEach((probe) => probe.mockRestore());
    close();
  });

  it("skips a membership marked unavailable", () => {
    const { pool, close } = setup();
    pool.markUnavailable("m1", "ENOENT");
    expect(pool.getState("m1")?.healthStatus).toBe("unavailable");
    expect(pool.selectMembership()?.id).toBe("m2");
    close();
  });

  it("validates exact targets against the active catalog", () => {
    const { pool, close } = setup();
    const chosen = { mode: "pinned", primary: codexTarget, fallback: claudeTarget } as const;
    expect(() => pool.validateSelection(chosen)).not.toThrow();
    expect(pool.checkTarget({ ...codexTarget, model: "gpt-unknown" }, "worker")).toBe("invalid");
    expect(pool.checkTarget({ ...claudeTarget, accountId: "m1" }, "worker")).toBe("invalid");
    expect(pool.checkTarget({ ...codexTarget, reasoningEffort: "max" }, "worker")).toBe("invalid");

    pool.setModelEfforts({ "codex-cli": { "gpt-6-luna": ["low"] } });
    expect(pool.checkTarget(codexTarget, "worker")).toBe("invalid");
    expect(() => pool.validateSelection(chosen)).toThrow(expect.objectContaining({ status: 409, code: "CONFLICT" }));
    expect(pool.modelCatalog()[0]?.models.find((model) => model.model === "gpt-6-luna")?.efforts).toEqual(["low"]);
    close();
  });

  it("bypasses worker slots for lead but reports unavailable and cooldown accounts", () => {
    const { pool, close } = setup();
    expect(pool.checkTarget(codexTarget, "worker")).toBe("ready");
    pool.acquireSlot("m1");
    expect(pool.checkTarget(codexTarget, "worker")).toBe("busy");
    expect(pool.checkTarget(codexTarget, "spec")).toBe("busy");
    expect(pool.checkTarget(codexTarget, "lead")).toBe("ready");
    pool.releaseSlot("m1");
    pool.markCooldown("m1", 600, "limit");
    expect(pool.checkTarget(codexTarget, "lead")).toBe("limited");
    pool.resetCooldown("m1");
    pool.markUnavailable("m1", "ENOENT");
    expect(pool.checkTarget(codexTarget, "lead")).toBe("unavailable");
    close();
  });

  it("offers only proven separate Codex homes as backups without exposing paths", () => {
    const { pool, close, primaryHome, otherHome } = setup(true);
    const primary = () => pool.modelCatalog().find((account) => account.accountId === "m1");
    expect(primary()?.backupAccountIds).toEqual(["m2", "other"]);
    expect(JSON.stringify(pool.modelCatalog())).not.toContain(primaryHome);
    expect(pool.exhaustedAccounts("m1")).toEqual(new Set(["m1", "alias"]));
    expect(() => pool.validateSelection({ mode: "pinned", primary: codexTarget, fallback: { ...codexTarget, accountId: "alias" } }))
      .toThrow(expect.objectContaining({ status: 409 }));

    fs.rmdirSync(otherHome);
    expect(primary()?.backupAccountIds).toEqual(["m2"]);
    expect(pool.checkTarget({ ...codexTarget, accountId: "other" }, "worker")).toBe("ready");
    close();
  });

  it("anchors an inherited relative Codex home before launching in another directory", () => {
    const { pool, close } = setup();
    vi.stubEnv("CODEX_HOME", path.join("cli-homes", "account"));
    try {
      expect(codexEnv(pool.getMembership("m1"))).toEqual({ CODEX_HOME: path.join(process.cwd(), "cli-homes", "account") });
      expect(codexEnv(pool.getMembership("m2"))).toEqual({});
    } finally {
      vi.unstubAllEnvs();
      close();
    }
  });

  it("counts local turns across known aliases of the same account", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, loader, close, cfgPath, yaml } = setup(true);
    fs.writeFileSync(cfgPath, yaml.replace("priority: 3, concurrencyLimit: 1, windowLimit: 10",
      "priority: 3, concurrencyLimit: 1, windowLimit: 15"));
    expect(loader.reload()).toBe(true);
    pool.syncConfig();
    for (let i = 0; i < 5; i++) {
      pool.recordWindowUsage("m1");
      pool.recordWindowUsage("alias");
    }
    expect(pool.checkTarget(codexTarget, "lead")).toBe("limited");
    expect(pool.checkTarget({ ...codexTarget, accountId: "alias" }, "worker")).toBe("limited");
    expect(pool.checkTarget({ ...codexTarget, accountId: "other" }, "worker")).toBe("ready");
    vi.setSystemTime(new Date("2026-09-10T12:10:00.000Z"));
    expect(pool.checkTarget(codexTarget, "worker")).toBe("ready");
    close();
  });

  it("rechecks a reserved slot without counting it against itself", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, close } = setup(true);
    for (let i = 0; i < 9; i++) pool.recordWindowUsage("alias");

    const reservedWindowStartedAt = pool.acquireSlot("m1");
    const reservation = { reserved: true, reservedWindowStartedAt };
    expect(pool.checkTarget(codexTarget, "worker")).toBe("limited");
    expect(pool.checkTarget(codexTarget, "worker", reservation)).toBe("ready");

    pool.observeQuota("alias", [limit]);
    expect(pool.checkTarget(codexTarget, "worker", reservation)).toBe("limited");
    close();
  });

  it("keeps a new local window's usage when its reservation came from the prior window", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, close } = setup();
    const reservedWindowStartedAt = pool.acquireSlot("m1");

    vi.setSystemTime(new Date("2026-09-10T12:10:00.000Z"));
    for (let i = 0; i < 10; i++) pool.recordWindowUsage("m1");
    expect(pool.checkTarget(codexTarget, "spec", { reserved: true, reservedWindowStartedAt })).toBe("limited");
    close();
  });

  it("uses the persisted resetless window end after reopening SQLite", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, repo, close, cfgPath, dbPath } = setup(true);
    pool.observeQuota("alias", [limit]);
    expect(pool.checkTarget(codexTarget, "worker")).toBe("limited");
    repo.models.saveNotice({ accountId: "alias", window: "five_hour", endsAt: "2026-09-10T12:10:00.000Z",
      firstObservedAt: limit.observedAt, dismissedAt: "2026-09-10T12:00:01.000Z", revision: 1 });
    vi.setSystemTime(new Date("2026-09-10T12:09:00.000Z"));
    pool.observeQuota("alias", [{ ...limit, observedAt: "2026-09-10T12:09:00.000Z" }]);
    expect(pool.quotaSignalsFor("alias")).toMatchObject([{ status: "exhausted", endsAt: "2026-09-10T12:10:00.000Z" }]);
    expect(pool.selectMembership({ preferredId: "alias" })?.id).toBe("alias");
    expect(["m1", "alias"]).not.toContain(pool.selectMembership({ preferredId: "m1", quotaContinuation: true })?.id);
    close();

    vi.setSystemTime(new Date("2026-09-10T12:10:00.000Z"));
    const db = openDatabase(dbPath);
    const loader = new ProvidersConfigLoader(cfgPath);
    const restarted = new ProviderPool(new DaemonRepository(db), loader);
    expect(restarted.checkTarget(codexTarget, "worker")).toBe("ready");
    loader.close();
    db.close();
  });

  it("isolates session IDs and quota state when a Codex home is replaced", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, repo, close, aliasHome, otherHome } = setup(true);
    const workspace = repo.createWorkspace({ name: "test", rootPath: path.dirname(aliasHome) });
    const chat = repo.createChatSession({ workspaceId: workspace.id, membershipId: "alias" });
    repo.updateChatSession(chat.id, { externalSessionId: "prior-chat" });
    const task = repo.createTask({ workspaceId: workspace.id, prompt: "Task" });
    const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "fake.jsonl", membershipId: "alias" });
    repo.updateTaskRunSession(run.id, "prior-run");
    const unrelated = repo.createChatSession({ workspaceId: workspace.id, membershipId: "m1" });
    repo.updateChatSession(unrelated.id, { externalSessionId: "other-chat" });
    const aliasTarget = { ...codexTarget, accountId: "alias" };
    const previous = pool.quotaIdentity("alias");
    pool.recordWindowUsage("alias");
    pool.markCooldown("alias", 600, "limit");
    pool.observeQuota("alias", [limit], previous);
    repo.models.saveNotice({ accountId: "alias", window: "five_hour", endsAt: "2026-09-10T12:10:00.000Z",
      firstObservedAt: limit.observedAt, dismissedAt: limit.observedAt, revision: 1 });

    fs.rmSync(aliasHome, { recursive: true });
    fs.symlinkSync(otherHome, aliasHome, "junction");
    expect(pool.checkTarget(aliasTarget, "worker")).toBe("ready");
    expect(repo.getChatSession(chat.id)?.externalSessionId).toBeNull();
    expect(repo.getTaskRun(run.id)?.externalSessionId).toBeNull();
    expect(repo.getChatSession(unrelated.id)?.externalSessionId).toBe("other-chat");
    expect(repo.models.listNotices()).toEqual([]);
    expect(pool.getState("alias")).toMatchObject({ cooldownUntil: null, windowStartedAt: null, windowCount: 0 });

    pool.observeQuota("alias", [limit], previous);
    expect(pool.getState("alias")?.quota).toEqual([]);
    pool.observeQuota("alias", [limit], pool.quotaIdentity("alias"));
    expect(pool.checkTarget(aliasTarget, "worker")).toBe("limited");
    close();
  });

  it("ignores observations from a run using a replaced Codex configuration", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const { pool, loader, close, cfgPath, yaml, primaryHome, otherHome } = setup(true);
    const previous = pool.quotaIdentity("m1");
    fs.writeFileSync(cfgPath, yaml.replace(JSON.stringify(primaryHome), JSON.stringify(otherHome)));
    expect(loader.reload()).toBe(true);
    pool.syncConfig();

    pool.observeQuota("m1", [limit], previous);
    expect(pool.getState("m1")?.quota).toEqual([]);
    expect(pool.checkTarget(codexTarget, "worker")).toBe("ready");
    pool.observeQuota("m1", [limit], pool.quotaIdentity("m1"));
    expect(pool.checkTarget(codexTarget, "worker")).toBe("limited");
    close();
  });
});
