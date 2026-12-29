import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultConfigSchema, type AdapterContract, type AdapterRunInput, type ModelSelection, type ModelTarget, type ProviderMembershipConfig, type SpecPayload, type VaultConfig, type Workspace, type WsServerMessage } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { isProcessAlive, processStartTime, WorktreeManager, type ProvidersConfigLoader } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { DagScheduler } from "../orchestrator/dag-scheduler.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { SpecEngine } from "./spec-engine.js";

const SECRET = "sk-1234567890abcdef123456";
const draft = { summary: "export", design: `use ${SECRET}`, acceptanceCriteria: ["works"], affectedModules: ["app"] };
const task = (key: string, dependsOn: string[] = []) => ({ key, title: key, prompt: `do ${key}`, files: [`src/${key}.ts`], dependsOn });
const review = {
  edgeCases: [], costRisks: [], finalSpec: "final",
  assumptions: [{ id: "a1", kind: "objection", statement: "format?", severity: "high" }],
  tasks: [task("one"), task("two", ["one"])]
};
const fenced = (value: unknown) => `Here:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const primary = { accountId: "primary", model: "claude-opus-5-6", reasoningEffort: "high" } as const;
const backup = { accountId: "backup", model: "claude-haiku-5-5", reasoningEffort: "low" } as const;
const reserve = { accountId: "reserve", model: "claude-sonnet-5-6", reasoningEffort: "medium" } as const;
const pinned = (target: ModelTarget, fallback: ModelTarget | null = null): ModelSelection =>
  ({ mode: "pinned", primary: target, fallback });
const claudeMember = (id: string, priority: number) => {
  const claudeConfigDir = path.join(dir, `claude-${id}`);
  fs.mkdirSync(claudeConfigDir, { recursive: true });
  return { ...member(id, priority), adapter: "claude-code", claudeConfigDir };
};

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let workspace: Workspace;
let pool: ProviderPool;
let calls: AdapterRunInput[];
let broadcasts: WsServerMessage[];
let replies: string[];
let exitCode: number;
let runningEngine: SpecEngine | null;

const member = (id: string, priority: number): ProviderMembershipConfig => ({
  id, adapter: "fake", label: id, binary: process.execPath, priority, concurrencyLimit: 1, windowLimit: 100, windowDurationSec: 60, enabled: true
});

const fake = {
  id: "fake", binary: "fake-cli",
  buildCommand: (input: AdapterRunInput) => {
    calls.push(input);
    const reply = replies[calls.length - 1] ?? "no reply";
    return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(reply)});process.exitCode=${exitCode}`], cwd: input.cwd };
  },
  parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
} as unknown as AdapterContract;

function engineWith(memberships: ProviderMembershipConfig[], adapter: AdapterContract = fake, timeoutMs?: number, getVaultConfig?: () => VaultConfig) {
  const loader = { getConfig: () => ({ memberships, defaultCooldownSec: 60, errorRules: { rate_limit: [], auth: [], transient: [] },
    quota: { criticalRatio: 0.85, minHeadroomGain: 0.2 } }), getMembership: (id: string) => memberships.find((m) => m.id === id) };
  pool = new ProviderPool(repo, loader as unknown as ProvidersConfigLoader);
  runningEngine = new SpecEngine({ repo, providerPool: pool, dataDir: dir, timeoutMs, getVaultConfig,
    resolveAdapter: () => adapter, onBroadcast: (msg) => broadcasts.push(msg) });
  return runningEngine;
}

async function run(engine: SpecEngine) {
  const spec = engine.start(workspace, { request: "add export" });
  expect(spec.payload.status).toBe("running");
  await engine.whenSettled(spec.id);
  return { spec, payload: repo.getArtifact(spec.id)!.payload };
}

const slots = () => pool.listStates().map((s) => s.activeRuns);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  workspace = repo.createWorkspace({ name: "w", rootPath: dir });
  calls = [];
  broadcasts = [];
  replies = [fenced(draft), fenced(review)];
  exitCode = 0;
  runningEngine = null;
});

afterEach(async () => {
  await runningEngine?.stop();
  db.close();
  // Windows can hold the folder for a moment after a killed CLI is gone, and rmSync does not retry "permission denied".
  await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 10_000, interval: 100 });
});

describe("SpecEngine", () => {
  it("observes a live warning and applies a pending choice only when the next pass starts", async () => {
    const claude = getAdapter("claude-code");
    const gates = [path.join(dir, "finish-draft"), path.join(dir, "finish-review")];
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }], { ...fake,
      parseLine: claude.parseLine.bind(claude), readQuota: claude.readQuota!.bind(claude),
      buildCommand: (input) => {
        const pass = calls.length;
        calls.push(input);
        const script = `console.log(JSON.stringify({type:"rate_limit_event",rate_limit_info:{status:"allowed_warning",rateLimitType:"five_hour"}}));`
          + `const check=setInterval(() => {if(require("node:fs").existsSync(${JSON.stringify(gates[pass])})) {`
          + `clearInterval(check);process.stdout.write(${JSON.stringify(replies[pass])});}},20);`;
        return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
      }
    });
    const selection = { mode: "pinned", primary: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" }, fallback: null } as const;
    const next = { ...selection, primary: { ...selection.primary, model: "claude-sonnet-5-6" } } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await vi.waitFor(() => expect(pool.getState("m1")?.quota).toMatchObject([
      { window: "five_hour", status: "warning" }
    ]), { timeout: 20_000 });
    expect(slots()).toEqual([1]);
    const revision = (repo.getArtifact(spec.id)!.payload.selectionState as { revision: number }).revision;
    const changed = engine.updateSelection(spec.id, { selection: next, revision });
    expect(changed.payload.selectionState).toMatchObject({ selection, nextSelection: next, revision: revision + 1 });
    expect(() => engine.updateSelection(spec.id, { selection: { mode: "auto" }, revision })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    fs.writeFileSync(gates[0]!, "");
    await vi.waitFor(() => expect(repo.getArtifact(spec.id)?.payload.selectionState).toMatchObject({ selection: next, nextSelection: null }));
    const pending = engine.updateSelection(spec.id, { selection: { mode: "auto" }, revision: revision + 2 });
    fs.writeFileSync(gates[1]!, "");
    await engine.whenSettled(spec.id);
    expect(calls.map(({ model }) => model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6"]);
    expect(repo.getArtifact(spec.id)?.payload).toMatchObject({ status: "awaiting_approval", selectionState: pending.payload.selectionState });
    const idle = engine.updateSelection(spec.id, { selection, revision: revision + 3 });
    expect(idle.payload.selectionState).toMatchObject({ selection, nextSelection: null, revision: revision + 4 });
    expect(broadcasts.at(-1)).toMatchObject({ kind: "artifact.updated", artifact: idle });
  });

  it.each([false, true])("reads a failed Codex pass's rollout only for the launch account (changed: %s)", async (changed) => {
    const codex = getAdapter("codex-cli");
    const home = path.join(dir, "codex-home");
    const threadId = "00000000-0000-7000-8000-000000000002";
    const now = new Date();
    const sessions = path.join(home, "sessions", `${now.getFullYear()}`, `${now.getMonth() + 1}`.padStart(2, "0"), `${now.getDate()}`.padStart(2, "0"));
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, `rollout-test-${threadId}.jsonl`), JSON.stringify({ timestamp: now.toISOString(),
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 1800 } } } }) + "\n");
    const account = { ...member("m1", 1), adapter: "codex-cli", codexHome: home };
    const gate = path.join(dir, "finish-codex-draft");
    const engine = engineWith([account], { ...fake, parseLine: codex.parseLine.bind(codex),
      buildCommand: (input) => {
        const script = `const check=setInterval(() => {if(require("node:fs").existsSync(${JSON.stringify(gate)})) {`
          + `clearInterval(check);console.log(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(threadId)}}));`
          + `process.stderr.write("rate limit reached");process.exitCode=1;}},20);`;
        return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
      }
    });
    const spec = engine.start(workspace, { request: "add export" });
    if (changed) {
      account.codexHome = path.join(dir, "replacement-home");
      fs.mkdirSync(account.codexHome);
      pool.syncConfig();
    }
    fs.writeFileSync(gate, "");
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)?.payload).toMatchObject({ status: "failed", error: expect.stringContaining("rate limit reached") });
    const quota = pool.getState("m1")?.quota;
    if (changed) expect(quota).toEqual([]);
    else expect(quota).toMatchObject([{ window: "five_hour", status: "exhausted" }]);
    expect(slots()).toEqual([0]);
  });

  it("pins both passes and snapshots child choices", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli" }]);
    const worker = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      fallback: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" } } as const;
    const lead = { mode: "pinned", primary: worker.fallback, fallback: null } as const;
    const chat = repo.createChatSession({ workspaceId: workspace.id, leadSelection: lead, workerSelection: worker });
    const spec = engine.start(workspace, { request: "add export", chatSessionId: chat.id });
    expect(spec.payload.selectionState).toMatchObject({ selection: worker });
    repo.models.saveChat(chat.id, { ...chat.leadState!, revision: 1 }, { mode: "auto" }, 0);
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "awaiting_approval", architectMembershipId: "m2", skepticMembershipId: "m2" });
    expect(calls.map(({ model, effort, readOnly }) => [model, effort, readOnly])).toEqual([
      ["gpt-6.2-sol", "xhigh", true], ["gpt-6.2-sol", "xhigh", true]
    ]);
    expect(slots()).toEqual([0, 0]);
    const approved = engine.approve(spec.id, { resolutions: { a1: "CSV only" } });
    const worktreeManager = new WorktreeManager();
    const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir: dir });
    const dag = new DagScheduler({ repo, worktreeManager, orchestrator });
    const tasks = dag.materialize(approved);
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => repo.models.readTask(t.id).selection)).toEqual([worker, worker]);
  });

  it("checks the pinned spec slot before starting and keeps a busy account untouched", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli" }]);
    pool.acquireSlot("m2");
    const selection = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" }, fallback: null } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", draft: null });
    expect(calls).toHaveLength(0);
    expect(pool.getState("m2")).toMatchObject({ activeRuns: 1, windowCount: 1 });
    pool.releaseSlot("m2");
  });

  it("uses the configured backup for review when the first pass consumes the pinned account's last slot", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli", windowLimit: 1 }]);
    const selection = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      fallback: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" } } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({
      status: "awaiting_approval", draft: { summary: "export" }, architectMembershipId: "m2", skepticMembershipId: "m1",
      selectionState: { activeSlot: "fallback", selection }
    });
    expect(calls.map(({ model, effort }) => [model, effort])).toEqual([["gpt-6.2-sol", "xhigh"], ["claude-haiku-5-5", "low"]]);
    expect(pool.getState("m1")?.windowCount).toBe(1);
    expect(pool.getState("m2")).toMatchObject({ activeRuns: 0, windowCount: 1 });
  });

  it("pauses before either CLI starts when both selected accounts are limited", async () => {
    const engine = engineWith([claudeMember("primary", 1), claudeMember("backup", 2), claudeMember("reserve", 3)]);
    pool.markCooldown("primary", 60, "limit reached");
    pool.markCooldown("backup", 60, "limit reached");
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary, backup) });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({
      status: "awaiting_model", pauseId: expect.any(String), pausedPass: "architect", draft: null
    });
    expect(calls).toHaveLength(0);
    expect(slots()).toEqual([0, 0, 0]);
  });

  it("keeps Auto continuation pending when no spec account has quota", async () => {
    const engine = engineWith([claudeMember("primary", 1)]);
    pool.observeQuota("primary", [{ window: "five_hour", status: "exhausted", observedAt: new Date().toISOString(),
      usedRatio: 1, resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary) });
    await engine.whenSettled(spec.id);
    const paused = repo.getArtifact(spec.id)!.payload as SpecPayload;
    await expect(engine.continueSpec(spec.id, { pauseId: paused.pauseId!, revision: paused.selectionState!.revision,
      selection: { mode: "auto" } })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(repo.getArtifact(spec.id)!.payload.pauseId).toBe(paused.pauseId);
    expect(calls).toHaveLength(0);
  });

  it("moves a pinned pass to its backup on a model-scoped limit without cooling the account", async () => {
    const engine = engineWith([claudeMember("primary", 1), claudeMember("backup", 2)], {
      ...fake,
      classifyError: () => ({ errorClass: "rate_limit", retryAfterSec: 60, matchedRule: "quota", summary: "q", modelScoped: true }),
      buildCommand: (input) => {
        exitCode = calls.length === 0 ? 1 : 0;
        return fake.buildCommand(input);
      }
    });
    replies = ["quota reached", fenced(draft), fenced(review)];
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary, backup) });
    await engine.whenSettled(spec.id);
    expect(calls.map(({ model }) => model)).toEqual([primary.model, backup.model, backup.model]);
    expect(pool.getState("primary")?.cooldownUntil).toBeNull();
  });

  it("resumes only the interrupted review pass", async () => {
    const claude = getAdapter("claude-code");
    const engine = engineWith([claudeMember("primary", 1), claudeMember("backup", 2), claudeMember("reserve", 3)], {
      ...fake, classifyError: claude.classifyError.bind(claude),
      buildCommand: (input) => {
        exitCode = calls.length === 1 || calls.length === 2 ? 1 : 0;
        return fake.buildCommand(input);
      }
    });
    replies = [fenced(draft), "quota reached", "quota reached", fenced(review)];
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary, backup) });
    await engine.whenSettled(spec.id);
    const paused = repo.getArtifact(spec.id)!.payload as SpecPayload;
    expect(paused).toMatchObject({
      status: "awaiting_model", pauseId: expect.any(String), pausedPass: "skeptic", draft: { summary: "export" },
      review: null, selectionState: { activeSlot: "fallback", selection: pinned(primary, backup) }
    });
    expect(calls.map(({ model }) => model)).toEqual([primary.model, primary.model, backup.model]);
    expect(pool.getState("primary")?.healthStatus).toBe("cooldown");
    expect(pool.getState("backup")?.healthStatus).toBe("cooldown");
    const action = { pauseId: paused.pauseId!, revision: paused.selectionState!.revision, selection: pinned(reserve) };
    const resumed = engine.continueSpec(spec.id, action);
    await expect(engine.continueSpec(spec.id, action)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await resumed).payload).toMatchObject({
      status: "awaiting_approval", draft: paused.draft, architectMembershipId: "primary", skepticMembershipId: "reserve",
      selectionState: { selection: pinned(reserve), nextSelection: null }
    });
    expect(calls.map(({ model }) => model)).toEqual([primary.model, primary.model, backup.model, reserve.model]);
    expect(calls[3]!.prompt).toContain(JSON.stringify(paused.draft));
    expect(calls[3]!.prompt).toContain("You are the skeptic");
    expect(repo.getArtifact(spec.id)!.payload).not.toHaveProperty("pauseId");
    expect(repo.getArtifact(spec.id)!.payload).not.toHaveProperty("attemptPid");
    expect(slots()).toEqual([0, 0, 0]);
  });

  it("keeps a review action and the previous choice when the continuation CLI fails to spawn", async () => {
    const engine = engineWith([{ ...claudeMember("primary", 1), windowLimit: 1 }, claudeMember("reserve", 2)], {
      ...fake,
      buildCommand: (input) => {
        const command = fake.buildCommand(input);
        if (calls.length === 2) return { ...command, command: "definitely-not-installed-xyz" };
        return command;
      }
    });
    replies = [fenced(draft), fenced(review), fenced(review)];
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary) });
    await engine.whenSettled(spec.id);
    const paused = repo.getArtifact(spec.id)!.payload as SpecPayload;
    expect(paused.status).toBe("awaiting_model");
    const action = { pauseId: paused.pauseId!, revision: paused.selectionState!.revision, selection: pinned(reserve) };
    const held = { ...paused, attemptPid: process.pid };
    repo.updateArtifactPayload(spec.id, held);
    await expect(engine.continueSpec(spec.id, action)).rejects.toMatchObject({
      code: "CONFLICT", message: expect.stringMatching(new RegExp(`process ${process.pid}.*system monitor.*Continue`, "i"))
    });
    expect(calls).toHaveLength(1);
    expect(repo.getArtifact(spec.id)!.payload).toEqual(held);
    repo.updateArtifactPayload(spec.id, paused);
    await expect(engine.continueSpec(spec.id, action)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({
      status: "awaiting_model", pauseId: action.pauseId, pausedPass: "skeptic", draft: paused.draft, selectionState: paused.selectionState
    });
    expect(slots()).toEqual([0, 0]);
    expect((await engine.continueSpec(spec.id, action)).payload).toMatchObject({ status: "awaiting_approval", draft: paused.draft });
  });

  it("keeps a resumed spec recoverable through shutdown after its draft completes", async () => {
    const memberships = [{ ...claudeMember("primary", 1), windowLimit: 1 }, claudeMember("reserve", 2)];
    const engine = engineWith(memberships, {
      ...fake,
      buildCommand: (input) => input.prompt.includes("You are the skeptic")
        ? { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: input.cwd }
        : fake.buildCommand(input)
    });
    pool.recordWindowUsage(primary.accountId);
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary) });
    await engine.whenSettled(spec.id);
    const payload = () => repo.getArtifact(spec.id)!.payload as SpecPayload;
    const paused = payload();
    expect(paused).toMatchObject({ status: "awaiting_model", pausedPass: "architect" });
    const continued = engine.continueSpec(spec.id, {
      pauseId: paused.pauseId!, revision: paused.selectionState!.revision, selection: pinned(reserve)
    });
    expect(payload().attemptPid).toBeGreaterThan(0);
    expect(payload().selectionState).toEqual(paused.selectionState);
    await vi.waitFor(() => expect(payload()).toMatchObject({ draft: { summary: "export" }, attemptPid: expect.any(Number) }));
    const pid = payload().attemptPid!;
    const startedAt = await processStartTime(pid);
    expect(startedAt).toEqual(expect.any(Number));
    await vi.waitFor(() => expect(payload().attemptStartedAt).toBe(startedAt));
    await engine.stop();
    await continued;

    expect(isProcessAlive(pid)).toBe(false);
    const interrupted = payload();
    expect(interrupted).toMatchObject({ status: "awaiting_model", pauseId: expect.any(String), pausedPass: "skeptic" });
    expect(interrupted).not.toHaveProperty("attemptStartedAt");
    const reopened = engineWith(memberships);
    const completed = await reopened.continueSpec(spec.id, {
      pauseId: interrupted.pauseId!, revision: interrupted.selectionState!.revision, selection: { mode: "auto" }
    });
    expect(completed.payload).toMatchObject({ status: "awaiting_approval", draft: interrupted.draft });
    expect(calls.map(({ prompt }) => prompt.startsWith("You are the skeptic"))).toEqual([false, true]);
  });

  it("keeps the pause and ends the process if recording its provisional PID fails", async () => {
    const engine = engineWith([{ ...claudeMember("primary", 1), windowLimit: 1 }, claudeMember("reserve", 2)]);
    const spec = engine.start(workspace, { request: "add export", selection: pinned(primary) });
    await engine.whenSettled(spec.id);
    const paused = repo.getArtifact(spec.id)!.payload as SpecPayload;
    const update = repo.updateArtifactPayload.bind(repo);
    let pid: number | undefined;
    const write = vi.spyOn(repo, "updateArtifactPayload").mockImplementation((id, payload) => {
      const specPayload = payload as SpecPayload;
      if (specPayload.attemptPid && specPayload.selectionState?.revision === paused.selectionState!.revision) {
        pid = specPayload.attemptPid;
        throw new Error("PID write failed");
      }
      return update(id, payload);
    });
    try {
      await expect(engine.continueSpec(spec.id, {
        pauseId: paused.pauseId!, revision: paused.selectionState!.revision, selection: pinned(reserve)
      })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(pid).toBeGreaterThan(0);
      expect(isProcessAlive(pid!)).toBe(false);
      expect(repo.getArtifact(spec.id)!.payload).toEqual(paused);
      expect(slots()).toEqual([0, 0]);
    } finally {
      write.mockRestore();
    }
  });

  it("skips a lighter pending model on the exhausted account and pauses if its backup is unavailable", async () => {
    const claude = getAdapter("claude-code");
    const gate = path.join(dir, "finish-architect");
    const engine = engineWith([claudeMember("primary", 1), claudeMember("backup", 2), claudeMember("reserve", 3)], {
      ...fake, classifyError: claude.classifyError.bind(claude),
      buildCommand: (input) => {
        calls.push(input);
        const script = `const check=setInterval(() => {if(require("node:fs").existsSync(${JSON.stringify(gate)})) {`
          + `clearInterval(check);console.error("quota reached");process.exitCode=1;}},20);`;
        return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
      }
    });
    const original = pinned(primary);
    const next = pinned({ ...backup, accountId: "primary" }, backup);
    const spec = engine.start(workspace, { request: "add export", selection: original });
    const active = () => repo.getArtifact(spec.id)!.payload as SpecPayload;
    await vi.waitFor(() => expect(active().selectionState?.activeSlot).toBe("primary"));
    const updated = engine.updateSelection(spec.id, { revision: active().selectionState!.revision, selection: next });
    pool.acquireSlot("backup");
    fs.writeFileSync(gate, "");
    await engine.whenSettled(spec.id);
    expect(active()).toMatchObject({
      status: "awaiting_model", pauseId: expect.any(String), pausedPass: "architect", selectionState: updated.payload.selectionState
    });
    expect(calls.map(({ model }) => model)).toEqual([primary.model]);
    expect(slots()).toEqual([0, 1, 0]);
    pool.releaseSlot("backup");
  });

  it("locks approval until every red flag is resolved", async () => {
    const engine = engineWith([member("m1", 1), member("m2", 2)]);
    const { spec, payload } = await run(engine);
    expect(payload.status).toBe("awaiting_approval");
    expect(() => engine.approve(spec.id, { resolutions: {} })).toThrow(/red flag/i);
    expect(() => engine.approve(spec.id, { resolutions: { a1: "  " } })).toThrow(/red flag/i);
    // An answer to nothing would be stored unmasked, as keys are not scrubbed.
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x", [SECRET]: "y" } })).toThrow(/unknown assumption/i);
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x", constructor: "y" } })).toThrow(/unknown assumption/i);
    expect(JSON.stringify(repo.getArtifact(spec.id))).not.toContain(SECRET);
    expect(engine.approve(spec.id, { resolutions: { a1: "CSV only" } }).payload.status).toBe("approved");
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x" } })).toThrow(/awaiting approval/i);
    expect(() => engine.approve("art_missing", { resolutions: {} })).toThrow(/not found/i);
    expect(broadcasts.map((m) => m.kind)).toContain("artifact.updated");
  });

  it("uses two memberships read-only and masks secrets", async () => {
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ architectMembershipId: "m1", skepticMembershipId: "m2", sameMembershipFallback: false, error: null });
    expect((payload.plan as { nodes: unknown[] }).nodes).toHaveLength(2);
    expect(calls.map((c) => [c.readOnly, c.cwd])).toEqual([[true, dir], [true, dir]]);
    expect(calls[1]!.prompt).toContain("add export");
    expect(calls[1]!.prompt).toMatch(/never globs/i);
    expect(calls[1]!.prompt).toMatch(/Set `redFlag` to true/);
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(calls[1]!.prompt).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  it("keeps the number of the issue it was made from", async () => {
    const engine = engineWith([member("m1", 1), member("m2", 2)]);
    const spec = engine.start(workspace, { request: "add export", issue: { number: 12, includeOutsiders: false, hash: "a".repeat(40) } });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "awaiting_approval", issueNumber: 12 });
  });

  it("falls back to the architect membership when it is the only one", async () => {
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "awaiting_approval", skepticMembershipId: "m1", sameMembershipFallback: true });
  });

  it.each([
    ["prose-only output", ["I would rather chat."], 0],
    ["a cyclic task list", [fenced(draft), fenced({ ...review, tasks: [task("one", ["two"]), task("two", ["one"])] })], 0],
    ["a failing CLI", [`boom ${SECRET}`], 1]
  ])("fails on %s and releases slots", async (_name, output, code) => {
    replies = output;
    exitCode = code;
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ status: "failed", plan: null });
    expect(payload.error).toBeTruthy();
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  // A CLI that starts its own child, like the real shims do, and never answers.
  const hanging = (pidFile: string) => ({
    ...fake,
    buildCommand: (input: AdapterRunInput) => ({
      command: process.execPath,
      args: ["-e", `const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit",detached:process.platform==="win32"});require("fs").writeFileSync(${JSON.stringify(pidFile)},process.pid+" "+c.pid);setInterval(()=>{},1000)`],
      cwd: input.cwd
    })
  }) as AdapterContract;

  async function readPids(pidFile: string): Promise<number[]> {
    for (let i = 0; i < 800; i++) {
      const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split(" ").map(Number) : [];
      if (pids.length === 2) return pids;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("CLI never started");
  }

  it("stop() kills the whole CLI tree, fails the run and frees the slot", async () => {
    const pidFile = path.join(dir, "pids");
    const engine = engineWith([member("m1", 1)], hanging(pidFile));
    const spec = engine.start(workspace, { request: "add export" });
    const pids = await readPids(pidFile);
    await engine.stop();
    expect(pids.map(isProcessAlive)).toEqual([false, false]);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", error: expect.stringMatching(/stopped/) });
    expect(slots()).toEqual([0]);
  }, 40_000);

  it("kills the whole CLI tree on timeout", async () => {
    const pidFile = path.join(dir, "pids");
    // Fired by hand: a real timeout can end a CLI on a busy machine before it has started its child.
    const timers = vi.spyOn(globalThis, "setTimeout");
    const engine = engineWith([member("m1", 1)], hanging(pidFile), 123_456);
    const spec = engine.start(workspace, { request: "add export" });
    const fire = timers.mock.calls.find(([, ms]) => ms === 123_456)![0] as () => void;
    timers.mockRestore();
    const pids = await readPids(pidFile);
    fire();
    await engine.whenSettled(spec.id);
    expect(pids.map(isProcessAlive)).toEqual([false, false]);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", error: expect.stringMatching(/timeout/) });
  }, 40_000);

  const running = (command: string, script = "") => ({
    ...fake, buildCommand: (input: AdapterRunInput) => ({ command, args: ["-e", script], cwd: input.cwd })
  }) as AdapterContract;

  it.each([
    ["prints too much", running(process.execPath, `process.stdout.write("x".repeat(17 * 1024 * 1024)); setInterval(() => {}, 1000)`), /output too large/],
    ["cannot be started", running("definitely-not-installed-xyz"), /ENOENT/],
    ["explains its failure on stdout", running(process.execPath, `console.log("quota used up"); process.exitCode = 1`), /quota used up/]
  ])("fails and frees the slot when the CLI %s", async (_name, adapter, error) => {
    const { payload } = await run(engineWith([member("m1", 1)], adapter));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(slots()).toEqual([0]);
  }, 40_000);

  it("fails instead of letting the skeptic review half a draft", async () => {
    replies = [fenced({ ...draft, design: "d".repeat(25_000) }), fenced(review)];
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/too long/) });
    expect(calls).toHaveLength(1);
    expect(slots()).toEqual([0, 0]);
  });

  it("masks a stderr secret that straddles the truncation point", async () => {
    const noisy = {
      ...fake,
      buildCommand: (input: AdapterRunInput) => ({
        command: process.execPath,
        args: ["-e", `process.stderr.write(${JSON.stringify(`${SECRET} ${"x".repeat(489)}`)});process.exitCode=1`],
        cwd: input.cwd
      })
    } as AdapterContract;
    const { payload } = await run(engineWith([member("m1", 1)], noisy));
    expect(payload.status).toBe("failed");
    expect(payload.error).not.toContain(SECRET.slice(-9));
  });

  it("applies the project's deny paths to both passes and removes the settings files", async () => {
    fs.writeFileSync(path.join(dir, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [private.txt]\n");
    fs.writeFileSync(path.join(dir, "private.txt"), "x");
    const seen: { file: string; body: string }[] = [];
    const claude = {
      ...fake, id: "claude-code",
      buildCommand: (input: AdapterRunInput) => {
        seen.push({ file: input.settingsFile!, body: fs.readFileSync(input.settingsFile!, "utf8") });
        return fake.buildCommand(input);
      }
    } as AdapterContract;
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)], claude));
    expect(payload.status).toBe("awaiting_approval");
    expect(seen).toHaveLength(2);
    for (const { file, body } of seen) {
      expect(body).toMatch(/Read\([^)]*private\.txt\)/);
      expect(body).toMatch(/Read\([^)]*acp\.sqlite\)/);
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it("rejects duplicate assumption ids", async () => {
    replies = [fenced(draft), fenced({ ...review, assumptions: [review.assumptions[0], review.assumptions[0]] })];
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/duplicate assumption/i) });
  });

  it("rejects assumption ids that only become equal once they are masked", async () => {
    const [flag] = review.assumptions;
    replies = [fenced(draft), fenced({ ...review, assumptions: [{ ...flag, id: SECRET }, { ...flag, id: `${SECRET}x` }] })];
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/duplicate assumption/i) });
  });

  it("fails when no membership is eligible", async () => {
    const { payload } = await run(engineWith([]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/membership/i) });
  });

  it("passes read-write attached folders as read-only on both spec passes", async () => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-attached-")));
    try {
      fs.writeFileSync(path.join(folder, ".env"), "SECRET=value");
      fs.mkdirSync(path.join(folder, ".obsidian"));
      workspace = repo.updateWorkspaceAttachedFolders(workspace.id, [
        { id: "docs", label: "Docs", path: folder, access: "read-write" }
      ]);
      const settings: string[][] = [];
      const claude = {
        ...fake, id: "claude-code",
        buildCommand: (input: AdapterRunInput) => {
          settings.push(JSON.parse(fs.readFileSync(input.settingsFile!, "utf8")).permissions.deny);
          return fake.buildCommand(input);
        }
      } as AdapterContract;
      const { payload } = await run(engineWith([claudeMember("m1", 1), claudeMember("m2", 2)], claude));
      expect(payload.status).toBe("awaiting_approval");
      expect(calls).toHaveLength(2);
      const rulePath = folder.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`);
      for (const [index, input] of calls.entries()) {
        expect(input.addDirs).toContain(folder);
        expect(input.writableDirs ?? []).toEqual([]);
        expect(settings[index]).toContain(`Edit(${rulePath})`);
        expect(settings[index]).toContain(`Edit(${rulePath}/**)`);
        for (const name of [".obsidian", ".trash", ".git", ".env"]) {
          expect(settings[index]).toContain(`Read(${rulePath}/${name})`);
        }
        expect(input.prompt).toContain(`# Attached Folders\n- Docs (read-only): ${folder}`);
      }
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("adds shared and project Vault folders as read-only on both spec passes", async () => {
    const rootPath = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-vault-")));
    try {
      const projectSubpath = "Projects/demo";
      const folders = [path.join(rootPath, "Shared"), path.join(rootPath, projectSubpath)];
      for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
      workspace = repo.updateWorkspaceVaultSubpath(workspace.id, projectSubpath);
      const config = VaultConfigSchema.parse({ rootPath, sharedFolders: ["Shared"] });
      const settings: string[][] = [];
      const claude = {
        ...fake, id: "claude-code",
        buildCommand: (input: AdapterRunInput) => {
          settings.push(JSON.parse(fs.readFileSync(input.settingsFile!, "utf8")).permissions.deny);
          return fake.buildCommand(input);
        }
      } satisfies AdapterContract;

      const { payload } = await run(engineWith([claudeMember("m1", 1), claudeMember("m2", 2)], claude, undefined, () => config));

      expect(payload.status).toBe("awaiting_approval");
      expect(calls).toHaveLength(2);
      for (const [index, input] of calls.entries()) {
        expect(input.addDirs).toEqual(expect.arrayContaining(folders));
        expect(input.writableDirs ?? []).toEqual([]);
        expect(input.prompt).toContain("# Attached Folders");
        for (const folder of folders) {
          const rulePath = folder.replaceAll("\\", "/").replace(/^([A-Z]):\//i, (_, drive: string) => `/${drive.toLowerCase()}/`);
          expect(settings[index]).toEqual(expect.arrayContaining([`Edit(${rulePath})`, `Edit(${rulePath}/**)`]));
          expect(input.prompt).toContain(`(read-only): ${folder}`);
        }
      }
    } finally {
      fs.rmSync(rootPath, { recursive: true, force: true });
    }
  });

  it("skips a deleted attached folder on both spec passes", async () => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-deleted-")));
    workspace = repo.updateWorkspaceAttachedFolders(workspace.id, [
      { id: "deleted", label: "Deleted", path: folder, access: "read-only" }
    ]);
    fs.rmdirSync(folder);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
      expect(payload.status).toBe("awaiting_approval");
      expect(calls).toHaveLength(2);
      for (const input of calls) {
        expect(input.addDirs ?? []).not.toContain(folder);
        expect(input.prompt).not.toContain(folder);
        expect(input.prompt).not.toContain("# Attached Folders");
      }
      expect(warn).toHaveBeenCalledWith("[acp-daemon] Spec:", expect.stringContaining('Skipped attached folder "Deleted"'));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the full prompt budget for near-limit Codex read-only spec reviews with attached folders", async () => {
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-codex-")));
    const attached = Array.from({ length: 5 }, (_, i) => {
      const target = path.join(folder, `d${i}-${"a".repeat(180)}`, "b".repeat(180));
      fs.mkdirSync(target, { recursive: true });
      return { id: `docs-${i}`, label: `Docs ${i}`, path: target, access: "read-only" as const };
    });
    workspace = repo.updateWorkspaceAttachedFolders(workspace.id, attached);
    try {
      const largeDraft = { ...draft, design: "d".repeat(22_000) };
      replies = [fenced(largeDraft), fenced(review)];
      const codex = { ...fake, id: "codex-cli" } as AdapterContract;
      const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)], codex));
      expect(payload.status).toBe("awaiting_approval");
      expect(calls).toHaveLength(2);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
