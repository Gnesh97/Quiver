import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, getAdapter } from "@acp/adapters";
import { isProcessAlive, killProcessTree, loadAcpConfig, ProvidersConfigLoader, spawnProcess, WorktreeManager } from "@acp/core";
import { TASK_PROFILES, type AdapterContract, type ModelSelection, type WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { DagScheduler } from "./dag-scheduler.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { cleanup as cleanupSkills, hasSession, HANGS as SKILL_WORKER, ref, setup as setupSkills, write } from "./run-skills.test.setup.js";
import { copyTemplateRepo } from "./test-git-template.js";

vi.mock("@acp/core", async (original) => {
  const core = await original<typeof import("@acp/core")>();
  return { ...core, spawnProcess: vi.fn(core.spawnProcess), killProcessTree: vi.fn(core.killProcessTree) };
});

const realSpawn = vi.mocked(spawnProcess).getMockImplementation()!;

// These fixtures have no descendants. Keep the real tree kill for the grandchild regression.
function stopSingleWorker(): void {
  vi.mocked(killProcessTree).mockImplementation(async (pid) => {
    if (isProcessAlive(pid)) process.kill(pid, "SIGTERM");
  });
}

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.restoreAllMocks();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const RATE_LIMITED = `
  require('fs').writeFileSync('partial.txt', 'half done\\n');
  console.error('429 rate limit retry-after: 30');
  console.error('process exiting');
  process.exitCode = 1;
`;
const SUCCEEDS = `console.log('AGENT: done')`;
const HANGS = `
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'sess-1' }));
  setInterval(() => {}, 1000);
`;

interface Calls {
  build: string[];
  resume: Array<{ sessionId: string; prompt: string }>;
}

function mockAdapter(id: string, script: string, calls: Calls, supportsSessionResume = true): AdapterContract {
  const command = (cwd: string, source: string) => ({ command: process.execPath, args: ["-e", source], cwd });
  return {
    id,
    binary: `mock-${id}`,
    capabilities: {
      supportsJsonStream: true,
      supportsMidFlightSteering: false,
      supportsSessionResume,
      supportsMcpInjection: false,
      supportsEffortFlag: false,
      supportsApprovalHook: false
    },
    buildCommand: ({ cwd, prompt }) => {
      calls.build.push(prompt);
      // A continuation of a hanging adapter must terminate.
      return command(cwd, calls.build.length > 1 && script === HANGS ? SUCCEEDS : script);
    },
    buildResumeCommand: ({ cwd, sessionId, prompt }) => {
      calls.resume.push({ sessionId, prompt });
      return command(cwd, SUCCEEDS);
    },
    parseLine: (line, stream) => {
      const sessionId = line.includes("thread.started") ? (JSON.parse(line) as { thread_id: string }).thread_id : undefined;
      return {
        type: stream === "stderr" ? "run.error" : "run.output",
        summary: line,
        data: {},
        highSignal: stream === "stderr" || line.startsWith("AGENT:"),
        externalSessionId: sessionId
      };
    },
    healthCheck: async () => ({ ok: true, version: "1", error: null }),
    classifyError
  };
}

function missingBinaryAdapter(id: string, cwds: string[]): AdapterContract {
  return {
    ...mockAdapter(id, SUCCEEDS, { build: [], resume: [] }),
    buildCommand: ({ cwd }) => {
      cwds.push(cwd);
      return { command: "nonexistent-binary-xyz-123", args: [], cwd };
    }
  };
}

function setup(adapters: Record<string, AdapterContract>, maxHandoffs = 2, extraMemberships = "", skills?: string) {
  const repoDir = tmpDir("acp-fs-repo-");
  copyTemplateRepo(repoDir);

  const dataDir = tmpDir("acp-fs-data-");
  const cfgPath = path.join(dataDir, "providers.yaml");
  fs.writeFileSync(
    cfgPath,
    `version: 1\ndefaultCooldownSec: 60\nmaxHandoffs: ${maxHandoffs}\nmemberships:\n` +
      `  - { id: m1, adapter: codex-cli, label: M1, binary: codex, priority: 1 }\n` +
      `  - { id: m2, adapter: claude-code, label: M2, binary: claude, priority: 2 }\n` +
      extraMemberships +
      `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`,
    "utf8"
  );
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(cfgPath);
  const pool = new ProviderPool(repo, loader);
  const messages: WsServerMessage[] = [];
  const worktrees = new WorktreeManager();
  const skillsFile = path.join(dataDir, "skills.yaml");
  if (skills) fs.writeFileSync(skillsFile, skills);
  const orchestrator = new RunOrchestrator({
    repo,
    worktreeManager: worktrees,
    dataDir,
    providerPool: pool,
    resolveAdapter: (id) => adapters[id]!,
    skillsFile,
    onBroadcast: (m) => messages.push(m)
  });
  const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    db.close();
    loader.close();
  });
  const failedUpdates = () => messages.filter((m) => m.kind === "task.updated" && m.task.status === "failed");
  return { repo, pool, orchestrator, ws, messages, failedUpdates, worktrees, skillsFile, loader };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const newCalls = (): Calls => ({ build: [], resume: [] });

const PRIMARY = { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "high" } as const;
const BACKUP = { accountId: "m2", model: "claude-haiku-5-5", reasoningEffort: "xhigh" } as const;
const PINNED = { mode: "pinned", primary: PRIMARY, fallback: BACKUP } as const satisfies ModelSelection;
const BACKUP_ONLY = { mode: "pinned", primary: BACKUP, fallback: null } as const satisfies ModelSelection;

describe("Worker quota pauses", () => {
  it.each(["claude-code", "codex-cli"] as const)("pauses on an exhausted %s account without error text", async (id) => {
    const thread = "11111111-1111-1111-1111-111111111111";
    const event = id === "claude-code"
      ? { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } }
      : { type: "thread.started", thread_id: thread };
    const real = getAdapter(id);
    const adapter = mockAdapter(id, `console.log(${JSON.stringify(JSON.stringify(event))}); process.exitCode = 1;`, newCalls());
    adapter.parseLine = real.parseLine.bind(real);
    adapter.readQuota = real.readQuota?.bind(real);
    const other = id === "codex-cli" ? "claude-code" : "codex-cli";
    const h = setup({ [id]: adapter, [other]: mockAdapter(other, SUCCEEDS, newCalls()) });
    if (id === "codex-cli") {
      const home = tmpDir("acp-fs-codex-");
      vi.stubEnv("CODEX_HOME", home);
      const now = new Date();
      const dir = path.join(home, "sessions", String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `rollout-${thread}.jsonl`), JSON.stringify({
        timestamp: now.toISOString(), payload: { type: "token_count", rate_limits: {
          primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 600 }
        } }
      }) + "\n");
    }
    const selection = id === "claude-code" ? BACKUP_ONLY : { ...PINNED, fallback: null };

    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", { selection });
    await waitFor(() => !h.orchestrator.isBusy(task.id));

    expect(h.pool.getState(run.membershipId!)?.quota).toMatchObject([{ status: "exhausted" }]);
    expect(h.repo.getTaskRun(run.id)).toMatchObject({ status: "failed", errorClass: "rate_limit" });
    expect(h.repo.getTask(task.id)?.status).toBe("needs_approval");
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: run.id }]);

    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    const alternative = id === "codex-cli" ? "m2" : "m1";
    h.pool.markCooldown(alternative, 60, "429");
    const resume = () => h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, { mode: "auto" });
    await expect(resume()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("pending");
    h.pool.resetCooldown(alternative);
    await resume();
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    expect(h.repo.listTaskRuns(task.id).map(r => r.membershipId)).toEqual([run.membershipId, alternative]);
  });

  it.each([false, true])("keeps the quota pause when the account Auto picked runs out during the handoff (refund fails: %s)", async (refundFails) => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const { task } = await h.orchestrator.startTask(h.ws, "fix it", { selection: { ...PINNED, fallback: null } });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    const runsBefore = h.pool.getState("m2")!.windowCount;
    if (refundFails) {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(h.repo, "refundProviderWindow").mockImplementation(() => { throw new Error("disk full"); });
    }
    const original = h.worktrees.getDiff.bind(h.worktrees);
    h.worktrees.getDiff = async (dir) => {
      h.pool.observeQuota("m2", [{ window: "five_hour", status: "exhausted", observedAt: new Date().toISOString(),
        usedRatio: 1, resetsAt: new Date(Date.now() + 60_000).toISOString() }]);
      return original(dir);
    };

    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, { mode: "auto" }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("pending");
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(1);
    expect(h.pool.getState("m2")).toMatchObject({ activeRuns: 0, windowCount: runsBefore + Number(refundFails) });
  });

  it.each(["auto", "auth"] as const)("leaves failures classified as before when the run has an account limit and mode %s", async (kind) => {
    const claude = getAdapter("claude-code");
    const signal = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    const adapter = mockAdapter("claude-code", `console.log(${JSON.stringify(signal)});
      ${kind === "auth" ? "console.error('401 unauthorized');" : ""} process.exitCode = 1;`, newCalls());
    adapter.parseLine = claude.parseLine.bind(claude);
    adapter.readQuota = claude.readQuota?.bind(claude);
    const h = setup({ "claude-code": adapter });

    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", kind === "auth" ? { selection: BACKUP_ONLY } : { provider: "claude-code" });
    await waitFor(() => !h.orchestrator.isBusy(task.id));

    expect(h.repo.getTaskRun(run.id)?.errorClass).toBe(kind === "auth" ? "auth" : "unknown");
    expect(h.repo.getTask(task.id)?.status).toBe("failed");
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toEqual([]);
  });

  it("skips exhausted account aliases throughout a handoff to scheduled Auto", async () => {
    vi.stubEnv("CODEX_HOME", tmpDir("acp-fs-codex-"));
    const release = path.join(tmpDir("acp-fs-stop-"), "release");
    const delayedLimit = `const timer = setInterval(() => {
      if (!require('fs').existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      ${RATE_LIMITED}
    }, 25);`;
    const codex = newCalls();
    const missing: string[] = [];
    const final = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", delayedLimit, codex),
      "claude-code": missingBinaryAdapter("claude-code", missing),
      "antigravity-cli": mockAdapter("antigravity-cli", SUCCEEDS, final)
    }, 2, "  - { id: m3, adapter: codex-cli, label: Alias, binary: codex, priority: 3 }\n" +
      "  - { id: m4, adapter: antigravity-cli, label: M4, binary: agy, priority: 4 }\n");

    const { task } = await h.orchestrator.startTask(h.ws, "fix it", { selection: PINNED });
    h.orchestrator.updateSelection(task.id, { selection: { mode: "auto" }, revision: task.selectionState!.revision });
    fs.writeFileSync(release, "");
    await waitFor(() => !h.orchestrator.isBusy(task.id));

    expect(codex.build).toHaveLength(1);
    expect(missing).toHaveLength(1);
    expect(final.build).toHaveLength(1);
    expect(h.repo.listTaskRuns(task.id)).toMatchObject([{ membershipId: "m1" }, { membershipId: "m2" }, { membershipId: "m4" }]);
    expect(h.repo.getTask(task.id)?.selectionState).toMatchObject({ selection: { mode: "auto" }, nextSelection: null });
  });

  it("uses exactly the configured backup once", async () => {
    const third = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", RATE_LIMITED, newCalls()),
      "antigravity-cli": mockAdapter("antigravity-cli", SUCCEEDS, third)
    }, 2, "  - { id: m3, adapter: antigravity-cli, label: M3, binary: agy, priority: 3 }\n");

    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", { selection: PINNED });
    await waitFor(() => !h.orchestrator.isBusy(task.id));

    const runs = h.repo.listTaskRuns(task.id);
    expect(runs).toMatchObject([
      { id: run.id, membershipId: "m1", status: "failed", errorClass: "rate_limit" },
      { membershipId: "m2", model: BACKUP.model, effort: BACKUP.reasoningEffort,
        status: "failed", errorClass: "rate_limit", handoffFromRunId: run.id }
    ]);
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    expect(item).toMatchObject({ kind: "quota_reached", runId: runs[1]!.id });
    expect(h.repo.models.continuation(task.id)).toMatchObject({ pauseId: item!.id, runId: runs[1]!.id });
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "needs_approval", selectionState: { selection: PINNED, activeSlot: "fallback" } });
    expect(third.build).toEqual([]);
    expect(h.repo.listEventsByTask(task.id).filter((event) => event.type === "run.handoff").map((event) => event.payload)).toMatchObject([
      { fromMembershipId: "m1", fromModel: PRIMARY.model, fromEffort: PRIMARY.reasoningEffort,
        toMembershipId: "m2", toModel: BACKUP.model, toEffort: BACKUP.reasoningEffort, reason: "rate_limit" }
    ]);
    expect(h.pool.listStates().map((state) => state.activeRuns)).toEqual([0, 0, 0]);
  });

  it.each(["ready", "queued", "limited"] as const)("checks the dispatch owner before creating a %s task", async (availability) => {
    const first = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, first),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    if (availability === "queued") {
      const limit = h.pool.getMembership("m1")!.concurrencyLimit;
      for (let i = 0; i < limit; i++) h.pool.acquireSlot("m1");
    } else if (availability === "limited") {
      h.pool.markCooldown("m1", 60, "429");
    }

    const options = {
      selection: { ...PINNED, fallback: null },
      assertCanDispatch: () => { throw new Error("Dispatch owner changed"); }
    };
    await expect(h.orchestrator.startOrQueue(h.ws, "fix it", options)).rejects.toThrow("Dispatch owner changed");
    expect(h.repo.listTasks()).toEqual([]);
    expect(h.repo.listInboxItems()).toEqual([]);
    expect(first.build).toEqual([]);
  });

  it("pauses before first spawn when both targets are full", async () => {
    const first = newCalls();
    const second = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, first),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, second)
    });
    h.pool.markCooldown("m1", 60, "429");
    h.pool.markCooldown("m2", 60, "429");

    const { task, run } = await h.orchestrator.startOrQueue(h.ws, "original", { selection: PINNED, skipVerification: true });
    expect(run).toBeNull();
    expect(task).toMatchObject({ status: "needs_approval", worktreePath: null });
    expect(first.build).toEqual([]);
    expect(second.build).toEqual([]);
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    expect(item).toMatchObject({ kind: "quota_reached", runId: null });
    expect(h.repo.models.continuation(task.id)).toMatchObject({ pauseId: item!.id, runId: null });
    expect(h.repo.models.queuedStart(task.id)).toMatchObject({ skipVerification: true });
    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(h.orchestrator.resolveInboxItem(item!.id, "dismissed", undefined, BACKUP_ONLY)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, PINNED)).rejects.toMatchObject({ code: "CONFLICT" });

    h.pool.resetCooldown("m2");
    const resumed = h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY);
    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await resumed).toMatchObject({ task: { id: task.id }, item: { id: item!.id, status: "approved" } });
    await waitFor(() => !h.orchestrator.isBusy(task.id));

    expect(h.repo.listTasks().map((t) => t.id)).toEqual([task.id]);
    expect(h.repo.listTaskRuns(task.id)).toMatchObject([{ membershipId: "m2", model: BACKUP.model, effort: BACKUP.reasoningEffort, status: "completed" }]);
    expect(h.repo.models.continuation(task.id)).toBeNull();
    expect(h.repo.models.queuedStart(task.id)).toBeNull();
    expect(first.build).toEqual([]);
    expect(second.build).toHaveLength(1);
  });

  it("pauses the existing queued DAG node and holds its dependents", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const spec = h.repo.createArtifact({ workspaceId: h.ws.id, taskId: null, kind: "spec", title: "Spec", payload: {} });
    const first = h.repo.createTask({ workspaceId: h.ws.id, prompt: "first", selection: PINNED, specArtifactId: spec.id });
    const second = h.repo.createTask({ workspaceId: h.ws.id, prompt: "second", specArtifactId: spec.id });
    h.repo.updateTaskDependsOn(second.id, [first.id]);
    h.pool.markCooldown("m1", 60, "429");
    h.pool.markCooldown("m2", 60, "429");
    const scheduler = new DagScheduler({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktrees });

    await scheduler.tick(h.ws.id);
    await scheduler.tick(h.ws.id);
    expect(h.repo.getTask(first.id)?.status).toBe("needs_approval");
    expect(h.repo.getTask(second.id)?.status).toBe("queued");
    expect(h.repo.listInboxItems({ taskId: first.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: null }]);
    expect(h.repo.listTaskRuns(first.id)).toEqual([]);
    expect(h.repo.listTaskRuns(second.id)).toEqual([]);
    await scheduler.stop();
  });

  it("pauses when its chosen backup becomes unavailable before spawn", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const getDiff = h.worktrees.getDiff.bind(h.worktrees);
    h.worktrees.getDiff = (...args) => {
      h.pool.markUnavailable("m2", "missing binary");
      return getDiff(...args);
    };
    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", { selection: PINNED });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "needs_approval", handoffCount: 0 });
    expect(h.repo.listTaskRuns(task.id)).toMatchObject([{ id: run.id, status: "failed" }]);
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: run.id }]);
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
  });

  it("pauses before any spawn if its pre-start backup loses availability", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    h.pool.markCooldown("m1", 60, "429");

    const { task, run } = await h.orchestrator.startOrQueue(h.ws, "fix it", {
      selection: PINNED,
      onCreated: () => h.pool.markUnavailable("m2", "missing binary")
    });

    expect(run).toBeNull();
    expect(task.status).toBe("needs_approval");
    expect(h.repo.listTaskRuns(task.id)).toEqual([]);
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: null }]);
  });

  it("pauses an already queued task if its primary is limited and its backup was removed", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const limit = h.pool.getMembership("m1")!.concurrencyLimit;
    for (let i = 0; i < limit; i++) h.pool.acquireSlot("m1");
    const { task } = await h.orchestrator.startOrQueue(h.ws, "fix it", { selection: PINNED });
    expect(task.status).toBe("queued");

    for (let i = 0; i < limit; i++) h.pool.releaseSlot("m1");
    h.pool.markCooldown("m1", 60, "429");
    const { filePath } = h.loader;
    fs.writeFileSync(filePath, fs.readFileSync(filePath, "utf8").replace(/^.*id: m2,.*\n/m, ""));
    expect(h.loader.reload()).toBe(true);
    await expect(h.orchestrator.startOrQueue(h.ws, "new task with stale choice", { selection: PINNED })).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(h.orchestrator.startOrQueue(h.ws, task.prompt, { taskId: task.id }))
      .resolves.toMatchObject({ task: { id: task.id, status: "needs_approval" }, run: null });
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: null }]);
    expect(h.repo.listTaskRuns(task.id)).toEqual([]);
  });

  it("uses a pending Auto choice when the pinned account fills while preparing the checkout", async () => {
    const first = newCalls();
    const second = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, first),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, second)
    });
    await expect(h.orchestrator.startOrQueue(h.ws, "fix it", {
      selection: { ...PINNED, fallback: null },
      skipVerification: true,
      onCreated: (task) => {
        h.orchestrator.updateSelection(task.id, { selection: { mode: "auto" }, revision: task.selectionState!.revision });
        h.pool.markCooldown("m1", 60, "429");
      }
    })).resolves.toMatchObject({ task: { selectionState: { selection: { mode: "auto" }, nextSelection: null } }, run: { membershipId: "m2" } });
    expect(first.build).toHaveLength(0);
    expect(second.build).toHaveLength(1);
    expect(h.repo.listInboxItems({ status: "pending" })).toEqual([]);
  });

  it("pauses if the backup is removed and the primary fills during checkout preparation", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const { task, run } = await h.orchestrator.startOrQueue(h.ws, "fix it", {
      selection: PINNED,
      onCreated: () => {
        h.pool.markCooldown("m1", 60, "429");
        const { filePath } = h.loader;
        fs.writeFileSync(filePath, fs.readFileSync(filePath, "utf8").replace(/^.*id: m2,.*\n/m, ""));
        expect(h.loader.reload()).toBe(true);
      }
    });
    expect(run).toBeNull();
    expect(task.status).toBe("needs_approval");
    expect(h.repo.listTaskRuns(task.id)).toEqual([]);
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached", runId: null }]);
  });

  it("keeps the quota action pending if the candidate process fails to spawn", async () => {
    const candidates: string[] = [];
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": missingBinaryAdapter("claude-code", candidates)
    });
    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", {
      selection: { ...PINNED, fallback: null }
    });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });

    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY)).rejects.toMatchObject({ code: "CONFLICT" });

    expect(candidates).toEqual([task.worktreePath]);
    expect(fs.existsSync(path.join(task.worktreePath!, "partial.txt"))).toBe(true);
    expect(h.repo.listTaskRuns(task.id)).toMatchObject([{ id: run.id, status: "failed" }, { membershipId: "m2", pid: null, status: "failed" }]);
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "needs_approval", selectionState: task.selectionState, handoffCount: 0 });
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("pending");
    expect(h.repo.models.continuation(task.id)).toMatchObject({ pauseId: item!.id, runId: run.id });
    expect(h.repo.listEventsByTask(task.id).filter((event) => event.type === "run.handoff")).toEqual([]);
  });

  it("records the candidate PID before spawn confirmation while leaving the quota action pending", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const { task } = await h.orchestrator.startTask(h.ws, "fix it", { selection: { ...PINNED, fallback: null } });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    let pid: number | undefined;
    let atSpawn: { recordedPid: number | null; taskStatus?: string; approvalStatus?: string; started: boolean } | undefined;
    vi.mocked(spawnProcess).mockImplementationOnce((...args) => {
      const child = realSpawn(...args);
      pid = child.pid;
      child.once("spawn", () => {
        const candidate = h.repo.listTaskRuns(task.id).at(-1)!;
        atSpawn = {
          recordedPid: candidate.pid,
          taskStatus: h.repo.getTask(task.id)?.status,
          approvalStatus: h.repo.getInboxItem(item!.id)?.status,
          started: h.repo.listEventsByTask(task.id).some((event) => event.runId === candidate.id && event.type === "run.started")
        };
      });
      return child;
    });

    await h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY);
    expect(pid).toBeTypeOf("number");
    expect(atSpawn).toEqual({ recordedPid: pid, taskStatus: "needs_approval", approvalStatus: "pending", started: false });
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("approved");
  });

  it("stops the candidate if its PID cannot be recorded and keeps the quota action pending", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", HANGS, newCalls())
    });
    const { task } = await h.orchestrator.startTask(h.ws, "fix it", { selection: { ...PINNED, fallback: null } });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    let pid: number | undefined;
    vi.mocked(spawnProcess).mockImplementationOnce((...args) => {
      const child = realSpawn(...args);
      pid = child.pid;
      cleanups.push(async () => { if (pid && isProcessAlive(pid)) child.kill(); });
      return child;
    });
    vi.spyOn(h.repo, "updateTaskRunPid").mockImplementationOnce(() => { throw new Error("Cannot persist candidate PID"); });

    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(pid).toBeTypeOf("number");
    expect(isProcessAlive(pid!)).toBe(false);
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("pending");
    expect(h.repo.getTask(task.id)?.status).toBe("needs_approval");
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
  });

  it("does not continue a quota pause after an unverified prior PID", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it", {
      selection: { ...PINNED, fallback: null }
    });
    await waitFor(() => !h.orchestrator.isBusy(task.id));
    const [item] = h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    const stale = h.repo.createTaskRun({ taskId: task.id, provider: "claude-code", pid: process.pid, logPath: run.logPath });
    h.repo.finishTaskRun(stale.id, "reconciled", null);

    await expect(h.orchestrator.resolveInboxItem(item!.id, "approved", undefined, BACKUP_ONLY)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(h.repo.getInboxItem(item!.id)?.status).toBe("pending");
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(2);
  });
});

describe("RunOrchestrator failover and steering", () => {
  it.each(["saved start", "spec/DAG"])("appends queued notes in order for a %s before the scheduler starts it", async (kind) => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", SUCCEEDS, calls) });
    const spec = h.repo.createArtifact({ workspaceId: h.ws.id, taskId: null, kind: "spec", title: "Spec", payload: {} });
    const task = h.repo.createTask({
      workspaceId: h.ws.id, prompt: "fix it",
      ...(kind === "saved start" ? { queuedStart: { provider: "codex-cli" } } : { specArtifactId: spec.id })
    });
    const first = h.orchestrator.steerTask(task.id, "use pnpm");
    const second = h.orchestrator.steerTask(task.id, "run tests");
    const prompt = "fix it\n\nAdditional instruction:\nuse pnpm\n\nAdditional instruction:\nrun tests";
    const savedPrompt = h.repo.getTask(task.id)?.prompt;
    await expect(Promise.all([first, second])).resolves.toEqual([{ runId: null }, { runId: null }]);
    expect(savedPrompt).toBe(prompt);
    expect(h.repo.listTaskRuns(task.id)).toEqual([]);
    expect(h.repo.listEventsByTask(task.id)).toMatchObject([
      { type: "run.steered", runId: null, payload: { summary: "use pnpm" } },
      { type: "run.steered", runId: null, payload: { summary: "run tests" } }
    ]);
    expect(h.messages).toContainEqual(expect.objectContaining({ kind: "task.updated", task: expect.objectContaining({ prompt }) }));

    const scheduler = new DagScheduler({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktrees });
    await scheduler.tick(h.ws.id);
    await scheduler.stop();
    expect(calls.build[0]).toContain(prompt);
  });

  it("rejects queued skill and model changes without saving the note", async () => {
    const h = setup({});
    const task = h.repo.createTask({ workspaceId: h.ws.id, prompt: "fix it", queuedStart: {} });
    const error = { code: "CONFLICT", message: "Skills and models can be changed once the task starts." };
    await expect(h.orchestrator.steerTask(task.id, "go", [ref("late")])).rejects.toMatchObject(error);
    await expect(h.orchestrator.steerTask(task.id, "go", [], PINNED)).rejects.toMatchObject(error);
    expect(h.repo.getTask(task.id)?.prompt).toBe("fix it");
    expect(h.repo.listEventsByTask(task.id)).toEqual([]);
  });

  it("rejects a note during queued startup after the prompt has been read", async () => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", SUCCEEDS, calls) });
    const task = h.repo.createTask({ workspaceId: h.ws.id, prompt: "fix it", queuedStart: {} });
    const start = h.orchestrator.startTask(h.ws, task.prompt, { taskId: task.id });
    expect(h.repo.getTask(task.id)?.status).toBe("queued");
    await Promise.all([start, expect(h.orchestrator.steerTask(task.id, "too late")).rejects.toMatchObject({ code: "CONFLICT" })]);
    expect(h.repo.getTask(task.id)?.prompt).toBe(task.prompt);
    expect(calls.build[0]).not.toContain("too late");
  });

  it("rejects a stale note after skill resolution without stopping the replacement run", async () => {
    stopSingleWorker();
    const f = setupSkills("claude-code", { scripts: [SKILL_WORKER, SKILL_WORKER] });
    cleanups.push(cleanupSkills);
    cleanups.push(() => f.orchestrator.stopAll());
    write(path.join(f.global, "late"));
    const { task } = await f.orchestrator.startTask(f.ws, "fix it");
    await hasSession(f, task.id);
    const skills = [ref("late")];
    const resolved = await f.skills.resolve(skills, f.ws);
    let release!: () => void;
    const pending = new Promise<void>((done) => { release = done; });
    vi.spyOn(f.skills, "resolve").mockImplementationOnce(async () => {
      await pending;
      return resolved;
    });
    const slow = f.orchestrator.steerTask(task.id, "stale", skills);
    const fresh = await f.orchestrator.steerTask(task.id, "current");
    await vi.waitFor(() => expect(f.repo.listTaskRuns(task.id)[1]?.externalSessionId).toBe("sess-1"), { timeout: 20_000 });
    release();
    await expect(slow).rejects.toMatchObject({ code: "CONFLICT", message: "The task already moved on. Send the note again." });
    expect(f.launches).toHaveLength(2);
    expect(f.repo.listTaskRuns(task.id)[1]).toMatchObject({ id: fresh.runId, status: "running" });
    expect(f.repo.skills.listTaskSkills(task.id)).toEqual([]);
  });

  it("keeps a worker's file and stops its grandchild when steering resumes the session", async () => {
    const calls = newCalls();
    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      fs.writeFileSync("partial.txt", "work in progress");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync("child.pid", String(child.pid));
      ${HANGS}
    `;
    const h = setup({ "codex-cli": mockAdapter("codex-cli", script, calls) });
    const { task, run } = await h.orchestrator.startTask(h.ws, "build feature");
    const worktree = task.worktreePath!;
    const pidFile = path.join(worktree, "child.pid");
    await waitFor(() => fs.existsSync(pidFile) && h.repo.getTaskRun(run.id)?.externalSessionId === "sess-1");
    const childPid = Number(fs.readFileSync(pidFile, "utf8"));
    try {
      expect(isProcessAlive(childPid)).toBe(true);
      await h.orchestrator.steerTask(task.id, "continue");
      await waitFor(() => h.repo.getTask(task.id)?.status !== "running");
      expect(calls.resume).toHaveLength(1);
      expect(h.repo.getTask(task.id)?.worktreePath).toBe(worktree);
      expect(fs.readFileSync(path.join(worktree, "partial.txt"), "utf8")).toBe("work in progress");
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      if (isProcessAlive(childPid)) process.kill(childPid, "SIGTERM");
      if (run.pid && isProcessAlive(run.pid)) {
        process.kill(run.pid, "SIGTERM");
        await waitFor(() => h.repo.getTaskRun(run.id)?.status !== "running");
      }
    }
  });

  it.each(["codex-cli", "antigravity-cli"])("keeps the entire steering note in a fresh %s session after a 23000-character task", async (id) => {
    stopSingleWorker();
    const calls = newCalls();
    const h = setup({ [id]: mockAdapter(id, HANGS, calls, false) }, 2,
      "  - { id: m3, adapter: antigravity-cli, label: M3, binary: agy, priority: 3 }\n");
    const { task } = await h.orchestrator.startTask(h.ws, "x".repeat(23_000), id);
    const testCommand = { command: "pnpm", args: ["test", "x".repeat(180)] };
    fs.writeFileSync(path.join(h.ws.rootPath, ".acp.yaml"), JSON.stringify({ version: 1, verify: { test: [testCommand] } }));
    h.repo.updateWorkspaceAcpConfig(h.ws.id, loadAcpConfig(h.ws.rootPath), true);
    const note = "use pnpm ".repeat(400) + "then run tests";
    await h.orchestrator.steerTask(task.id, note);
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");
    expect(calls.build[1]).toContain(note);
    if (id === "antigravity-cli") expect(calls.build[1]).toContain("pnpm test");
    expect(calls.build[1]!.length).toBeLessThanOrEqual(24_000);
  });

  it("hands off to the next membership on rate_limit without failing the task", async () => {
    const first = newCalls();
    const second = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, first),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, second)
    });

    const { task } = await h.orchestrator.startTask(h.ws, "fix the parser", { profile: "deep_debug" });
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    const prefix = TASK_PROFILES.deep_debug.promptPrefix;
    expect(first.build).toEqual([`${prefix}fix the parser`]);
    expect(second.build[0]).toContain("Clean Handoff");
    expect(second.build[0]).toContain("fix the parser");
    expect(second.build[0]).not.toContain(prefix);
    expect(second.build[0]).toContain("diff --git a/partial.txt");

    const final = h.repo.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.prompt).toBe("fix the parser");
    expect(final.handoffCount).toBe(1);
    expect(h.failedUpdates()).toEqual([]);

    const runs = h.repo.listTaskRuns(task.id);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ status: "failed", errorClass: "rate_limit", membershipId: "m1" });
    expect(runs[1]).toMatchObject({ status: "completed", membershipId: "m2", handoffFromRunId: runs[0]!.id });
    expect(h.repo.listEventsByTask(task.id).some((e) => e.type === "run.handoff")).toBe(true);
    expect(h.pool.getState("m1")?.cooldownUntil).not.toBeNull();
    expect(h.pool.getState("m1")?.activeRuns).toBe(0);
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
  });

  it("fails the task when rate_limit has no handoff budget left", async () => {
    const h = setup(
      {
        "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
        "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
      },
      0
    );

    const { task } = await h.orchestrator.startTask(h.ws, "fix it");
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(h.repo.getTask(task.id)?.status).toBe("failed");
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(1);
    expect(h.pool.getState("m1")?.healthStatus).toBe("cooldown");
  });

  it("honors a stop requested while a handoff is in flight", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });
    let stopped: Promise<boolean> | undefined;
    h.orchestrator.setBroadcaster((m) => {
      if (m.kind === "event" && m.event.type === "run.handoff") stopped = h.orchestrator.stopTask(m.event.taskId);
    });

    const { task } = await h.orchestrator.startTask(h.ws, "fix it");
    await waitFor(() => stopped !== undefined);
    expect(await stopped).toBe(true);

    expect(h.repo.getTask(task.id)?.status).toBe("failed");
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(1);
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
  });

  it("steers by stopping the run and resuming the captured session", async () => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", HANGS, calls) });

    const { task } = await h.orchestrator.startTask(h.ws, "build feature", "codex-cli");
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.externalSessionId === "sess-1");

    const steering = h.orchestrator.steerTask(task.id, "also add unit test");
    await expect(h.orchestrator.steerTask(task.id, "again")).rejects.toThrow(/transition/i);
    const { runId } = await steering;
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(calls.resume).toEqual([{ sessionId: "sess-1", prompt: "also add unit test" }]);
    const runs = h.repo.listTaskRuns(task.id);
    expect(runs.map((r) => r.status)).toEqual(["stopped", "completed"]);
    expect(runs[1]!.id).toBe(runId);
    expect(h.repo.listEventsByTask(task.id).some((e) => e.type === "run.steered")).toBe(true);
    const final = h.repo.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.prompt).toBe("build feature");
    expect(final.handoffCount).toBe(0);
    expect(h.failedUpdates()).toEqual([]);
  });

  it("steers through a Clean Handoff prompt when the adapter cannot resume", async () => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", HANGS, calls, false) });

    const { task } = await h.orchestrator.startTask(h.ws, "build feature", "codex-cli");
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.externalSessionId === "sess-1");
    await h.orchestrator.steerTask(task.id, "also add unit test");
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(calls.resume).toEqual([]);
    expect(calls.build[1]).toContain("Clean Handoff");
    expect(calls.build[1]).toContain("also add unit test");
    expect(calls.build[1]).not.toContain(TASK_PROFILES.quick_fix.promptPrefix);
    expect(h.repo.getTask(task.id)?.status).toBe("done");
    expect(h.failedUpdates()).toEqual([]);
  });

  it("previews selection, fallback order and warnings without creating a task", async () => {
    const h = setup({ "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()) });
    fs.writeFileSync(path.join(h.ws.rootPath, "dirty.txt"), "x", "utf8");

    const preview = await h.orchestrator.previewDryRun(h.ws, {});

    expect(preview).toMatchObject({
      selectedMembershipId: "m1",
      adapter: "codex-cli",
      fallbackOrder: ["m2"],
      branchName: "acp/<task-id>",
      dirtyRepo: true
    });
    expect(preview.warnings.length).toBeGreaterThan(0);
    expect(h.repo.listTasks()).toEqual([]);
  });

  it.each(["failover", "steering"])("passes the skills on to the new session of a %s", async (kind) => {
    const first = newCalls();
    const second = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", kind === "failover" ? RATE_LIMITED : HANGS, first, false),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, second)
    }, 2, "", "version: 1\nmcpTools: {}\nskills:\n  - { id: s, profiles: [quick_fix], keywords: [], instructions: MINIMAL-DIFF }\n");
    const { task } = await h.orchestrator.startTask(h.ws, "fix it");
    if (kind === "steering") {
      await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.externalSessionId === "sess-1");
      await h.orchestrator.steerTask(task.id, "STEER-1");
    }
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");
    const prompt = kind === "failover" ? second.build[0]! : first.build[1]!;
    // A long prompt is cut at the end, so what the agent must follow comes before the diff.
    expect(prompt.indexOf("MINIMAL-DIFF")).toBeGreaterThan(0);
    expect(prompt.indexOf("MINIMAL-DIFF")).toBeLessThan(prompt.indexOf("## Current Worktree Diff"));
    if (kind === "steering") expect(prompt.indexOf("STEER-1")).toBeLessThan(prompt.indexOf("## Current Worktree Diff"));
  });

  it("masks secrets in skill texts", async () => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", SUCCEEDS, calls) }, 2, "", "version: 1\nmcpTools: {}\nskills:\n" +
      "  - { id: s, profiles: [quick_fix], keywords: [], instructions: Use sk-1234567890abcdef123456 to deploy }\n");
    const { task } = await h.orchestrator.startTask(h.ws, "fix it");
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");
    expect(calls.build[0]).toContain("Use [REDACTED_SECRET] to deploy");
  });

  it("refuses to start with an invalid skills file, naming it, and warns in the preview", async () => {
    const calls = newCalls();
    const h = setup({ "codex-cli": mockAdapter("codex-cli", SUCCEEDS, calls) }, 2, "", "version: [\n");
    await expect(h.orchestrator.startTask(h.ws, "fix it")).rejects.toThrow(h.skillsFile);
    expect(h.repo.listTasks()).toEqual([]);
    expect(h.pool.listStates().map((s) => s.activeRuns)).toEqual([0, 0]);
    expect(calls.build).toEqual([]);
    const { warnings } = await h.orchestrator.previewDryRun(h.ws, {});
    expect(warnings).toContainEqual(expect.stringContaining(h.skillsFile));
  });

  it("preserves read-only constraint across cross_review handoff", async () => {
    const first = newCalls();
    const second = newCalls();
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, first),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, second)
    });

    const { task } = await h.orchestrator.startTask(h.ws, "review auth", { profile: "cross_review" });
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(second.build[0]).toContain("Do not edit files.");
    expect(h.repo.getTask(task.id)?.status).toBe("done");
  });

  it("falls back on ENOENT during startTask, reusing the bootstrapped worktree", async () => {
    const cwds: string[] = [];
    const h = setup({
      "codex-cli": missingBinaryAdapter("codex-cli", cwds),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });

    const { task, run } = await h.orchestrator.startTask(h.ws, "fix it");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    expect(run.membershipId).toBe("m2");
    expect(h.repo.getTask(task.id)?.worktreePath).toBe(cwds[0]);
    expect(fs.existsSync(cwds[0]!)).toBe(true);
    expect(h.pool.getState("m1")?.healthStatus).toBe("unavailable");
    expect(h.pool.getState("m1")?.activeRuns).toBe(0);
    expect(h.failedUpdates()).toEqual([]);
  });

  it("rolls the worktree back and fails the task when every startTask attempt hits ENOENT", async () => {
    const cwds: string[] = [];
    const h = setup({
      "codex-cli": missingBinaryAdapter("codex-cli", cwds),
      "claude-code": missingBinaryAdapter("claude-code", cwds)
    });

    await expect(h.orchestrator.startTask(h.ws, "fix it")).rejects.toThrow(/ENOENT/);

    const task = h.repo.listTasks()[0]!;
    expect(task.status).toBe("failed");
    expect(task.worktreePath).toBeNull();
    expect(cwds).toHaveLength(2);
    expect(cwds[1]).toBe(cwds[0]);
    expect(fs.existsSync(cwds[0]!)).toBe(false);
    expect(h.pool.getState("m2")?.healthStatus).toBe("unavailable");
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
  });

  it("skips a fallback with a missing CLI during rate_limit handoff", async () => {
    const third = newCalls();
    const h = setup(
      {
        "codex-cli": mockAdapter("codex-cli", RATE_LIMITED, newCalls()),
        "claude-code": missingBinaryAdapter("claude-code", []),
        "antigravity-cli": mockAdapter("antigravity-cli", SUCCEEDS, third)
      },
      2,
      `  - { id: m3, adapter: antigravity-cli, label: M3, binary: agy, priority: 3 }\n`
    );

    const { task } = await h.orchestrator.startTask(h.ws, "fix it");
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(h.repo.getTask(task.id)?.status).toBe("done");
    expect(third.build).toHaveLength(1);
    expect(h.pool.getState("m2")?.healthStatus).toBe("unavailable");
    expect(h.pool.getState("m2")?.activeRuns).toBe(0);
    expect(h.failedUpdates()).toEqual([]);
  });

  it("keeps the continuation slot reserved while steering builds the handoff prompt", async () => {
    const h = setup({ "codex-cli": mockAdapter("codex-cli", HANGS, newCalls(), false) });
    const { task } = await h.orchestrator.startTask(h.ws, "build feature", "codex-cli");
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.externalSessionId === "sess-1");

    let activeDuringDiff: number | undefined;
    const original = h.worktrees.getDiff.bind(h.worktrees);
    h.worktrees.getDiff = async (dir) => {
      activeDuringDiff = h.pool.getState("m1")?.activeRuns;
      return original(dir);
    };
    await h.orchestrator.steerTask(task.id, "more");
    await waitFor(() => h.repo.getTask(task.id)?.status !== "running");

    expect(activeDuringDiff).toBe(1);
    expect(h.pool.getState("m1")?.activeRuns).toBe(0);
  });

  it("rejects startTask when explicit membershipId is unavailable or unknown", async () => {
    const h = setup({
      "codex-cli": mockAdapter("codex-cli", SUCCEEDS, newCalls()),
      "claude-code": mockAdapter("claude-code", SUCCEEDS, newCalls())
    });

    await expect(h.orchestrator.startTask(h.ws, "fix it", { membershipId: "missing" })).rejects.toThrow(/missing/i);
    h.pool.markCooldown("m1", 60, "429");
    await expect(h.orchestrator.startTask(h.ws, "fix it", { membershipId: "m1" })).rejects.toThrow(/m1/i);
    expect(h.repo.listTasks()).toEqual([]);
  });
});
