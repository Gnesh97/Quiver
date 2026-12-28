import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader } from "@acp/core";
import { ProviderMembershipConfigSchema, type ModelTarget, type ProviderMembershipConfig, type ProviderState, type QuotaWindow } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { accountEnv, profileHomeOf, ProviderPool } from "./provider-pool.js";

const tmpDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-pool-"));
  tmpDirs.push(dir);
  return dir;
}

function setup(withCodexHomes = false, extraMemberships = "") {
  const dir = makeTempDir();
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
    extraMemberships + `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`;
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
  return { pool: new ProviderPool(repo, loader), repo, loader, close, db, cfgPath, dbPath, yaml, primaryHome, aliasHome, otherHome };
}

const codexTarget: ModelTarget = { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "high" };
const claudeTarget: ModelTarget = { accountId: "m2", model: "claude-haiku-5-5", reasoningEffort: "high" };
const limit: QuotaWindow = { window: "five_hour", observedAt: "2026-09-10T12:00:00.000Z", resetsAt: null,
  status: "exhausted", usedRatio: 1 };

const codexAccount = ProviderMembershipConfigSchema.parse({
  id: "codex", adapter: "codex-cli", label: "Codex", binary: "codex", priority: 1
});
const claudeAccount = { ...codexAccount, id: "claude", adapter: "claude-code", label: "Claude", binary: "claude" };

describe("accountEnv", () => {
  it("drops Claude auth and provider selectors for an explicit profile", () => {
    const dropped = [
      "aNtHrOpIc_ApI_kEy",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_BEDROCK_BASE_URL",
      "ANTHROPIC_VERTEX_BASE_URL",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_FOUNDRY_RESOURCE",
      "cLaUdEcOdE"
    ];
    for (const key of dropped) vi.stubEnv(key, "inherited");
    vi.stubEnv("AWS_PROFILE", "aws-profile");
    vi.stubEnv("CLOUD_ML_PROJECT_ID", "cloud-project");
    vi.stubEnv("Claude_Config_Dir", "inherited-profile");

    const env = accountEnv({ ...claudeAccount, claudeConfigDir: "cli-homes/claude" }, {
      CLAUDE_CONFIG_DIR: "task-profile", TASK_SETTING: "enabled"
    });
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    for (const key of dropped) expect(keys).not.toContain(key.toUpperCase());
    expect(keys.filter((key) => key === "CLAUDE_CONFIG_DIR")).toHaveLength(1);
    expect(env).toMatchObject({
      CLAUDE_CONFIG_DIR: path.resolve("cli-homes/claude"), AWS_PROFILE: "aws-profile",
      CLOUD_ML_PROJECT_ID: "cloud-project", TASK_SETTING: "enabled"
    });
  });

  it("drops Codex auth overrides for an explicit profile", () => {
    const dropped = ["OPENAI_API_KEY", "Codex_Api_Key", "CODEX_ACCESS_TOKEN"];
    for (const key of dropped) vi.stubEnv(key, "inherited");
    vi.stubEnv("CODEX_HOME", "inherited-profile");

    const env = accountEnv({ ...codexAccount, codexHome: "cli-homes/codex" }, { CODEX_HOME: "task-profile" });
    const keys = Object.keys(env).map((key) => key.toUpperCase());
    for (const key of dropped) expect(keys).not.toContain(key.toUpperCase());
    expect(env.CODEX_HOME).toBe(path.resolve("cli-homes/codex"));
  });

  it("preserves inherited auth and provider settings for default accounts", () => {
    const inherited = {
      ANTHROPIC_API_KEY: "claude-key",
      ANTHROPIC_AUTH_TOKEN: "claude-auth",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      OPENAI_API_KEY: "openai-key",
      CODEX_API_KEY: "codex-key",
      CODEX_ACCESS_TOKEN: "codex-token"
    };
    for (const [key, value] of Object.entries(inherited)) vi.stubEnv(key, value);
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "cli-homes/claude");
    vi.stubEnv("CODEX_HOME", "cli-homes/codex");

    expect(accountEnv(claudeAccount)).toMatchObject({ ...inherited, CLAUDE_CONFIG_DIR: path.resolve("cli-homes/claude") });
    expect(accountEnv(codexAccount)).toMatchObject({ ...inherited, CODEX_HOME: path.resolve("cli-homes/codex") });
    for (const membership of [claudeAccount, codexAccount, null]) {
      expect(accountEnv(membership)).not.toHaveProperty("CLAUDECODE");
    }
  });
});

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

  it("probes each CLI with the selected account environment", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("OPENAI_API_KEY", "inherited");
    const { pool, close } = setup(true);
    try {
      const codex = vi.spyOn(getAdapter("codex-cli"), "healthCheck")
        .mockResolvedValue({ ok: true, version: "1", error: null });
      const claude = vi.spyOn(getAdapter("claude-code"), "healthCheck")
        .mockResolvedValue({ ok: true, version: "1", error: null });
      await pool.runHealthChecks();
      expect(codex).toHaveBeenCalledWith("codex", accountEnv(pool.getMembership("m1")));
      expect(claude).toHaveBeenCalledWith("claude", accountEnv(pool.getMembership("m2")));
    } finally {
      close();
    }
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
    const relative = path.join("cli-homes", "account");
    vi.stubEnv("CODEX_HOME", relative);
    expect(profileHomeOf(codexAccount)).toBe(path.resolve(relative));
    expect(accountEnv(codexAccount).CODEX_HOME).toBe(path.resolve(relative));
    expect(accountEnv(claudeAccount).CODEX_HOME).toBe(relative);
  });

  it("collapses an explicit ~/.claude profile with the default Claude account", () => {
    const home = makeTempDir();
    fs.mkdirSync(path.join(home, ".claude"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { pool, close } = setup(false,
      '  - { id: claude-alias, adapter: claude-code, label: Alias, binary: claude, priority: 3, claudeConfigDir: "~/.claude" }\n');
    try {
      expect(profileHomeOf(pool.getMembership("m2")!)).toBe(path.join(home, ".claude"));
      expect(pool.quotaIdentity("claude-alias")).toBe(pool.quotaIdentity("m2"));
      expect(pool.quotaAliases("m2")).toEqual(["m2", "claude-alias"]);
      expect(pool.quotaAliases("claude-alias")).toEqual(["m2", "claude-alias"]);
    } finally {
      close();
    }
  });

  it("offers distinct Claude profile directories as backups of each other", () => {
    const firstHome = makeTempDir();
    const secondHome = makeTempDir();
    vi.stubEnv("CODEX_HOME", firstHome);
    const { pool, close } = setup(false,
      `  - { id: claude-first, adapter: claude-code, label: First, binary: claude, priority: 3, claudeConfigDir: ${JSON.stringify(firstHome)} }\n` +
      `  - { id: claude-second, adapter: claude-code, label: Second, binary: claude, priority: 4, claudeConfigDir: ${JSON.stringify(secondHome)} }\n`);
    try {
      expect(pool.quotaIdentity("claude-first")).not.toBe(pool.quotaIdentity("claude-second"));
      expect(pool.quotaAliases("claude-first")).not.toContain("m1");
      const catalog = pool.modelCatalog();
      expect(catalog.find((account) => account.accountId === "claude-first")?.backupAccountIds).toContain("claude-second");
      expect(catalog.find((account) => account.accountId === "claude-second")?.backupAccountIds).toContain("claude-first");
    } finally {
      close();
    }
  });

  it("shares Antigravity quota across memberships and excludes them as each other's backups", () => {
    const ids = ["ag-first", "ag-second"];
    const { pool, close } = setup(false,
      "  - { id: ag-first, adapter: antigravity-cli, label: First, binary: ag, priority: 3 }\n" +
      "  - { id: ag-second, adapter: antigravity-cli, label: Second, binary: ag, priority: 4 }\n");
    try {
      const catalog = pool.modelCatalog();
      for (const id of ids) {
        expect(pool.quotaIdentity(id)).toBe("antigravity-cli:shared");
        expect(pool.quotaAliases(id)).toEqual(ids);
        expect(catalog.find((account) => account.accountId === id)?.backupAccountIds).toEqual(["m1", "m2"]);
      }
    } finally {
      close();
    }
  });

  it("binds a v0.6.x Claude account without discarding its sessions or quota state", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const home = makeTempDir();
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    const { db, repo, loader, close } = setup();
    try {
      db.prepare("UPDATE provider_state SET codex_home = ? WHERE membership_id = ?").run("v1:", "m2");
      const workspace = repo.createWorkspace({ name: "test", rootPath: home });
      const chat = repo.createChatSession({ workspaceId: workspace.id, membershipId: "m2" });
      repo.updateChatSession(chat.id, { externalSessionId: "prior-chat" });
      const task = repo.createTask({ workspaceId: workspace.id, prompt: "Task" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "claude-code", pid: null, logPath: "fake.jsonl", membershipId: "m2" });
      repo.updateTaskRunSession(run.id, "prior-run");
      const cooldownUntil = "2026-09-10T12:10:00.000Z";
      const notice = { accountId: "m2", window: "five_hour", endsAt: cooldownUntil,
        firstObservedAt: limit.observedAt, dismissedAt: limit.observedAt, revision: 1 } as const;
      repo.incrementProviderWindow("m2", 600);
      repo.markProviderCooldown("m2", cooldownUntil, "limit");
      repo.insights.saveQuota("m2", limit);
      repo.models.saveNotice(notice);

      const upgraded = new ProviderPool(repo, loader);
      const realHome = fs.realpathSync.native(home);
      const normalized = process.platform === "win32" ? realHome.toLowerCase() : realHome;
      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m2"))
        .toEqual({ codex_home: `v2:${normalized}` });
      expect(repo.getChatSession(chat.id)?.externalSessionId).toBe("prior-chat");
      expect(repo.getTaskRun(run.id)?.externalSessionId).toBe("prior-run");
      expect(upgraded.getState("m2")).toMatchObject({
        quota: [limit], windowCount: 1, windowStartedAt: limit.observedAt, cooldownUntil
      });
      expect(repo.models.listNotices()).toEqual([notice]);
    } finally {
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

  it("drops mixed-case profile keys from extra overrides in accountEnv", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-env-case-"));
    tmpDirs.push(dir);
    const claudeEnv = accountEnv(
      { id: "c1", adapter: "claude-code", label: "C1", binary: "claude", priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600, claudeConfigDir: dir },
      { claude_config_dir: path.join(dir, "wrong"), KEEP_ME: "1" }
    );
    expect(claudeEnv.CLAUDE_CONFIG_DIR).toBe(path.resolve(dir));
    expect(claudeEnv).not.toHaveProperty("claude_config_dir");
    expect(claudeEnv.KEEP_ME).toBe("1");

    const codexEnv = accountEnv(
      { id: "x1", adapter: "codex-cli", label: "X1", binary: "codex", priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600, codexHome: dir },
      { codex_home: path.join(dir, "wrong") }
    );
    expect(codexEnv.CODEX_HOME).toBe(path.resolve(dir));
    expect(codexEnv).not.toHaveProperty("codex_home");
  });

  it("keeps default Claude separate from explicit ~/.claude when inherited OAuth token is set", () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-token");
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined as unknown as string);
    delete process.env.CLAUDE_CONFIG_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-claude-oauth-"));
    tmpDirs.push(dir);
    const defaultHome = path.join(os.homedir(), ".claude");
    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: claude-default
    adapter: claude-code
    label: Default
    binary: claude
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
  - id: claude-explicit
    adapter: claude-code
    label: Explicit
    binary: claude
    priority: 2
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
    claudeConfigDir: ${JSON.stringify(defaultHome)}
`);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const loader = new ProvidersConfigLoader(cfgPath);
    const pool = new ProviderPool(new DaemonRepository(db), loader);
    try {
      expect(pool.quotaIdentity("claude-default")).not.toBe(pool.quotaIdentity("claude-explicit"));
      expect(pool.quotaAliases("claude-default")).toEqual(["claude-default"]);
    } finally {
      loader.close();
      db.close();
      vi.unstubAllEnvs();
    }
  });

  it("excludes shared Antigravity aliases from Auto selection and fallback order during cooldown", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-agy-shared-"));
    tmpDirs.push(dir);
    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: agy-1
    adapter: antigravity-cli
    label: Agy 1
    binary: agy
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
  - id: agy-2
    adapter: antigravity-cli
    label: Agy 2
    binary: agy
    priority: 2
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
  - id: claude-1
    adapter: claude-code
    label: Claude
    binary: claude
    priority: 3
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
`);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const loader = new ProvidersConfigLoader(cfgPath);
    const pool = new ProviderPool(new DaemonRepository(db), loader);
    try {
      expect(pool.getFallbackOrder("agy-1")).toEqual(["claude-1"]);
      pool.markCooldown("agy-1", 600, "limit");
      expect(pool.selectMembership()?.id).toBe("claude-1");
    } finally {
      loader.close();
      db.close();
    }
  });

  it("clears legacy v1: Claude state when the first binding switches to a different claudeConfigDir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-v1-switch-"));
    tmpDirs.push(dir);
    const other = path.join(dir, "other-claude");
    fs.mkdirSync(other);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const cfg: ProviderMembershipConfig = {
      id: "claude-legacy", adapter: "claude-code", label: "Legacy", binary: "claude",
      priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600,
      claudeConfigDir: other
    };
    repo.upsertProviderState(cfg);
    db.prepare("UPDATE provider_state SET codex_home = 'v1:', window_count = 4, window_started_at = ?, cooldown_until = ? WHERE membership_id = ?")
      .run("2026-09-10T12:00:00.000Z", "2026-09-10T13:00:00.000Z", "claude-legacy");
    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: claude-legacy
    adapter: claude-code
    label: Legacy
    binary: claude
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
    claudeConfigDir: ${JSON.stringify(other)}
`);
    const loader = new ProvidersConfigLoader(cfgPath);
    try {
      const pool = new ProviderPool(repo, loader);
      expect(pool.getState("claude-legacy")).toMatchObject({ windowCount: 0, windowStartedAt: null, cooldownUntil: null });
    } finally {
      loader.close();
      db.close();
    }
  });

  it("preserves legacy Codex v1:<home> state when upgrading with OPENAI_API_KEY set", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const home = makeTempDir();
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("OPENAI_API_KEY", "sk-test-inherited");
    const { db, repo, loader, close } = setup();
    try {
      const realHome = fs.realpathSync.native(home);
      const normalized = process.platform === "win32" ? realHome.toLowerCase() : realHome;
      db.prepare("UPDATE provider_state SET codex_home = ? WHERE membership_id = ?").run(`v1:${normalized}`, "m1");
      const workspace = repo.createWorkspace({ name: "test", rootPath: home });
      const task = repo.createTask({ workspaceId: workspace.id, prompt: "Task" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "fake.jsonl", membershipId: "m1" });
      repo.updateTaskRunSession(run.id, "legacy-codex-session");
      repo.incrementProviderWindow("m1", 600);

      const upgraded = new ProviderPool(repo, loader);
      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m1"))
        .toEqual({ codex_home: `v2:${normalized}::inherited-env` });
      expect(repo.getTaskRun(run.id)?.externalSessionId).toBe("legacy-codex-session");
      expect(upgraded.getState("m1")).toMatchObject({ windowCount: 1, windowStartedAt: limit.observedAt });
    } finally {
      close();
    }
  });

  it("enforces shared windowLimit across Antigravity aliases during Auto selection", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const dir = makeTempDir();
    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - { id: agy-1, adapter: antigravity-cli, label: Agy 1, binary: agy, priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 1, windowDurationSec: 3600 }
  - { id: agy-2, adapter: antigravity-cli, label: Agy 2, binary: agy, priority: 2, enabled: true, concurrencyLimit: 1, windowLimit: 5, windowDurationSec: 3600 }
  - { id: claude-1, adapter: claude-code, label: Claude, binary: claude, priority: 3, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600 }
`);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const loader = new ProvidersConfigLoader(cfgPath);
    const pool = new ProviderPool(new DaemonRepository(db), loader);
    try {
      pool.recordWindowUsage("agy-1");
      expect(pool.selectMembership()?.id).toBe("claude-1");
    } finally {
      loader.close();
      db.close();
    }
  });

  it("handles legacy v1: Claude upgrades with CLAUDE_CODE_OAUTH_TOKEN set", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const home = makeTempDir();
    vi.stubEnv("CLAUDE_CONFIG_DIR", home);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-inherited");
    const realHome = fs.realpathSync.native(home);
    const normalized = process.platform === "win32" ? realHome.toLowerCase() : realHome;
    const cooldownUntil = "2026-09-10T13:00:00.000Z";

    // Unchanged default Claude keeps inherited token state.
    const defaultSetup = setup();
    try {
      defaultSetup.db.prepare("UPDATE provider_state SET codex_home = 'v1:', window_count = 3, window_started_at = ?, cooldown_until = ? WHERE membership_id = ?")
        .run(limit.observedAt, cooldownUntil, "m2");
      const upgraded = new ProviderPool(defaultSetup.repo, defaultSetup.loader);
      expect(defaultSetup.db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m2"))
        .toEqual({ codex_home: `v2:${normalized}::inherited-env` });
      expect(upgraded.getState("m2")).toMatchObject({ windowCount: 3, windowStartedAt: limit.observedAt, cooldownUntil });
    } finally {
      defaultSetup.close();
    }

    // Switching to explicit claudeConfigDir pointing to the same folder drops inherited OAuth and resets old token cooldown.
    const dir = makeTempDir();
    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: m2
    adapter: claude-code
    label: Claude Explicit
    binary: claude
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
    claudeConfigDir: ${JSON.stringify(home)}
`);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    repo.upsertProviderState({
      id: "m2", adapter: "claude-code", label: "Claude Explicit", binary: "claude",
      priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600,
      claudeConfigDir: home
    });
    db.prepare("UPDATE provider_state SET codex_home = 'v1:', window_count = 3, window_started_at = ?, cooldown_until = ? WHERE membership_id = ?")
      .run(limit.observedAt, cooldownUntil, "m2");
    const loader = new ProvidersConfigLoader(cfgPath);
    try {
      const pool = new ProviderPool(repo, loader);
      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m2"))
        .toEqual({ codex_home: `v2:${normalized}` });
      expect(pool.getState("m2")).toMatchObject({ windowCount: 0, windowStartedAt: null, cooldownUntil: null });
    } finally {
      loader.close();
      db.close();
    }
  });

  it("clears quota and sessions when an explicit v2: Codex profile switches to inherited credentials", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const home = makeTempDir();
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("OPENAI_API_KEY", "sk-test-inherited");
    const realHome = fs.realpathSync.native(home);
    const normalized = process.platform === "win32" ? realHome.toLowerCase() : realHome;
    const dir = makeTempDir();
    const cfgPath = path.join(dir, "providers.yaml");
    const writeConfig = (withExplicitHome: boolean) => fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: m1
    adapter: codex-cli
    label: Codex
    binary: codex
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600${withExplicitHome ? `\n    codexHome: ${JSON.stringify(home)}` : ""}
`);
    writeConfig(true);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const loader = new ProvidersConfigLoader(cfgPath);
    try {
      const pool = new ProviderPool(repo, loader);
      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m1"))
        .toEqual({ codex_home: `v2:${normalized}` });
      const workspace = repo.createWorkspace({ name: "test", rootPath: dir });
      const task = repo.createTask({ workspaceId: workspace.id, prompt: "Task" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "fake.jsonl", membershipId: "m1" });
      repo.updateTaskRunSession(run.id, "explicit-codex-session");
      pool.recordWindowUsage("m1");
      pool.markCooldown("m1", 600, "limit");

      writeConfig(false);
      expect(loader.reload()).toBe(true);
      pool.syncConfig();

      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m1"))
        .toEqual({ codex_home: `v2:${normalized}::inherited-env` });
      expect(pool.getState("m1")).toMatchObject({ windowCount: 0, windowStartedAt: null, cooldownUntil: null });
      expect(repo.getTaskRun(run.id)?.externalSessionId).toBeNull();
    } finally {
      loader.close();
      db.close();
    }
  });

  it("clears quota and sessions when a v1: Codex home is replaced by a symlink before upgrade", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(limit.observedAt));
    const dir = makeTempDir();
    const workDir = path.join(dir, "work");
    const personalDir = path.join(dir, "personal");
    fs.mkdirSync(workDir);
    fs.mkdirSync(personalDir);
    const normalize = (p: string) => {
      const real = fs.realpathSync.native(p);
      return process.platform === "win32" ? real.toLowerCase() : real;
    };
    const oldResolved = normalize(workDir);
    const personalResolved = normalize(personalDir);
    fs.rmSync(workDir, { recursive: true });
    fs.symlinkSync(personalDir, workDir, process.platform === "win32" ? "junction" : "dir");

    const cfgPath = path.join(dir, "providers.yaml");
    fs.writeFileSync(cfgPath, `version: 1
defaultCooldownSec: 60
maxHandoffs: 3
errorRules: { rate_limit: [], auth: [], transient: [] }
memberships:
  - id: m1
    adapter: codex-cli
    label: Work
    binary: codex
    priority: 1
    enabled: true
    concurrencyLimit: 1
    windowLimit: 10
    windowDurationSec: 3600
    codexHome: ${JSON.stringify(workDir)}
`);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    repo.upsertProviderState({
      id: "m1", adapter: "codex-cli", label: "Work", binary: "codex",
      priority: 1, enabled: true, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 3600,
      codexHome: workDir
    });
    const workspace = repo.createWorkspace({ name: "test", rootPath: dir });
    const task = repo.createTask({ workspaceId: workspace.id, prompt: "Task" });
    const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "fake.jsonl", membershipId: "m1" });
    repo.updateTaskRunSession(run.id, "work-session");
    db.prepare("UPDATE provider_state SET codex_home = ?, window_count = 4, window_started_at = ?, cooldown_until = ? WHERE membership_id = ?")
      .run(`v1:${oldResolved}`, limit.observedAt, "2026-09-10T13:00:00.000Z", "m1");

    const loader = new ProvidersConfigLoader(cfgPath);
    try {
      const pool = new ProviderPool(repo, loader);
      expect(db.prepare("SELECT codex_home FROM provider_state WHERE membership_id = ?").get("m1"))
        .toEqual({ codex_home: `v2:${personalResolved}` });
      expect(pool.getState("m1")).toMatchObject({ windowCount: 0, windowStartedAt: null, cooldownUntil: null });
      expect(repo.getTaskRun(run.id)?.externalSessionId).toBeNull();
    } finally {
      loader.close();
      db.close();
    }
  });
});
