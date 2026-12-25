import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterContract, QuotaWindow } from "@acp/shared";
import { ProvidersConfigLoader, RoutingConfigLoader, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { codexEnv, codexHomeOf, ProviderPool } from "./provider-pool.js";
import { readRunLogs } from "../storage/jsonl-logger.js";
import { RunOrchestrator } from "./run-orchestrator.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-acct-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

const THREAD = "0199a213-81c0-7800-8aa1-bbab2a035a53";

/** Prints one JSON line; `utilization` in it is what the account reports. */
function fakeAdapter(id: string, report: Record<string, unknown> = {}, sleepMs = 0): AdapterContract {
  const script = `console.log(JSON.stringify({...${JSON.stringify(report)}, home: process.env.CODEX_HOME ?? null}));setTimeout(() => {}, ${sleepMs})`;
  return {
    id,
    binary: process.execPath,
    capabilities: {
      supportsJsonStream: true, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false
    },
    buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script], cwd }),
    buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script], cwd }),
    healthCheck: async () => ({ ok: true, version: "test", error: null }),
    classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line) => {
      const data = JSON.parse(line) as Record<string, unknown>;
      return { type: "run.output", summary: line, data, highSignal: true,
        ...(typeof data.thread === "string" ? { externalSessionId: data.thread } : {}) };
    },
    readUsage: (data) => typeof data.utilization === "number" ? { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 } : null,
    readQuota: (data, now): QuotaWindow[] => typeof data.utilization === "number"
      ? [{ window: "five_hour", usedRatio: data.utilization, resetsAt: new Date(now.getTime() + 3_600_000).toISOString(),
          status: "ok", observedAt: now.toISOString() }]
      : []
  };
}

function setup(adapters: AdapterContract[], { codexHome, limit = 2 }: { codexHome?: string; limit?: number } = {}) {
  const repoDir = tmp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n");
  git("add", "README.md");
  git("commit", "-m", "init");
  const dataDir = tmp();
  const common = `concurrencyLimit: ${limit}, windowLimit: 100, windowDurationSec: 18000, enabled: true`;
  fs.writeFileSync(path.join(dataDir, "providers.yaml"),
    `version: 1\nmemberships:\n` +
    `  - { id: m1, adapter: codex-cli, label: Codex Primary, binary: ${JSON.stringify(process.execPath)}, priority: 1, ${common}${codexHome ? `, codexHome: ${JSON.stringify(codexHome)}` : ""} }\n` +
    `  - { id: m2, adapter: claude-code, label: Claude Primary, binary: ${JSON.stringify(process.execPath)}, priority: 2, ${common} }\n` +
    `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(path.join(dataDir, "providers.yaml"));
  const pool = new ProviderPool(repo, loader);
  const routingConfigLoader = new RoutingConfigLoader(path.resolve(__dirname, "../../../../config/routing.yaml"));
  const orchestrator = new RunOrchestrator({
    repo, dataDir, providerPool: pool, routingConfigLoader, worktreeManager: new WorktreeManager(),
    resolveAdapter: (id) => adapters.find((a) => a.id === id)!
  });
  const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    loader.close();
    routingConfigLoader.close();
    db.close();
  });
  const finished = async (taskId: string) => {
    const deadline = Date.now() + 40_000;
    while ((repo.getTask(taskId)!.status === "running" || orchestrator.isBusy(taskId)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const routed = (taskId: string) => repo.listEventsByTask(taskId).find((e) => e.type === "routing.selected")!.payload;
  const usageRows = () => db.prepare("SELECT score, tier, effort, input_tokens FROM run_usage").all() as Array<Record<string, unknown>>;
  return { repo, pool, orchestrator, ws, finished, routed, usageRows, routingConfigLoader };
}

describe("account routing", () => {
  it("starts a routine task on the other account before the limit is hit", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    const first = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(first.task.id);
    expect(first.run.membershipId).toBe("m1");
    expect(t.pool.getState("m1")!.quota).toMatchObject([{ usedRatio: 0.9 }]);

    const second = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(second.task.id);
    expect(second.run.membershipId).toBe("m2");
    expect(t.routed(second.task.id).accountReason).toBe("Codex Primary is near its limit, so Claude Primary takes this task.");
    expect([first, second].map((s) => t.repo.listTaskRuns(s.task.id)[0]!.errorClass)).toEqual([null, null]);
  });

  it("keeps the account the user chose", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    const chosen = await t.orchestrator.startTask(t.ws, "p", { membershipId: "m1" });
    await t.finished(chosen.task.id);
    expect(chosen.run.membershipId).toBe("m1");
    expect(t.routed(chosen.task.id).accountReason).toBeUndefined();
  });

  it("keeps the concurrency limit with two starts at once", async () => {
    const t = setup([fakeAdapter("codex-cli", {}, 20_000), fakeAdapter("claude-code", {}, 20_000)], { limit: 1 });
    const results = await Promise.allSettled([1, 2, 3].map(() => t.orchestrator.startTask(t.ws, "p")));
    expect(results.flatMap((r) => r.status === "fulfilled" ? [r.value.run.membershipId] : []).sort()).toEqual(["m1", "m2"]);
    expect(results.filter((r) => r.status === "rejected")).toMatchObject([{ reason: { code: "NO_MEMBERSHIP" } }]);
  });

  it("queues a DAG task when no account is eligible", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    t.pool.markCooldown("m1", 600, "429");
    t.pool.markCooldown("m2", 600, "429");
    const row = t.repo.createTask({ workspaceId: t.ws.id, prompt: "p", specArtifactId: "art_x" });
    await expect(t.orchestrator.startTask(t.ws, "p", { taskId: row.id })).rejects.toMatchObject({ code: "NO_MEMBERSHIP" });
    expect(t.repo.getTask(row.id)!.status).toBe("queued");
  });

  it("shows the same account in the preview", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    const preview = await t.orchestrator.previewDryRun(t.ws, { prompt: "p" });
    expect(preview.selectedMembershipId).toBe("m2");
    expect(preview.warnings).toContain("Codex Primary is near its limit, so Claude Primary takes this task.");
  });

  it("runs each codex account in its own home and reads its limits there", async () => {
    const codexHome = tmp();
    const now = new Date();
    const day = path.join(codexHome, "sessions", String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-x-${THREAD}.jsonl`), JSON.stringify({ timestamp: now.toISOString(), type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 600 } } } }) + "\n");
    const t = setup([fakeAdapter("codex-cli", { thread: THREAD }), fakeAdapter("claude-code")], { codexHome });
    const { task, run } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    expect(JSON.parse(readRunLogs(run.logPath)[0]!.line)).toMatchObject({ home: codexHome });
    expect(t.pool.getState("m1")!.quota).toMatchObject([{ window: "five_hour", usedRatio: 0.4 }]);
  });

  it("forgets the reported limits on a manual reset, not when a cooldown expires", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    t.repo.markProviderCooldown("m1", new Date(Date.now() - 1000).toISOString(), "429");
    expect(t.pool.getState("m1")!.quota).toHaveLength(1);
    expect(t.pool.resetCooldown("m1")!.quota).toEqual([]);
  });

  it("ends the run normally when reading usage or limits throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => error.mockRestore());
    const broken = () => { throw new Error("odd report"); };
    const t = setup([{ ...fakeAdapter("codex-cli"), readUsage: broken, readQuota: broken }, fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    expect(t.repo.getTask(task.id)!.status).toBe("done");
    expect(error).toHaveBeenCalled();
  });

  it("keeps no slot when routing for the chosen account throws", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const config = t.routingConfigLoader.getConfig();
    const tierModels = Object.defineProperty({ ...config.tierModels }, "claude-code", {
      get: () => { throw new Error("bad routing"); }
    });
    vi.spyOn(t.routingConfigLoader, "getConfig").mockReturnValue({ ...config, tierModels });
    await expect(t.orchestrator.startTask(t.ws, "p", { membershipId: "m2" })).rejects.toThrow("bad routing");
    expect(t.pool.getState("m2")!.activeRuns).toBe(0);
  });

  it("expands ~ in a codex home the same way for the CLI and its session files", () => {
    const home = path.join(os.homedir(), ".codex-two");
    const m = { adapter: "codex-cli", codexHome: "~/.codex-two" } as Parameters<typeof codexHomeOf>[0];
    expect(codexEnv(m)).toEqual({ CODEX_HOME: home });
    expect(codexHomeOf(m)).toBe(home);
    expect(codexHomeOf({ ...m, codexHome: "~" })).toBe(os.homedir());
    expect(codexHomeOf({ ...m, codexHome: "rel/~x" })).toBe(path.resolve("rel/~x"));
  });

  it("forgets the reported limits when an account moves to another codex home", () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    let codexHome = "/homes/one";
    const loader = { getConfig: () => ({ memberships: [{ ...t.pool.getMembership("m1")!, codexHome }] }) };
    const pool = new ProviderPool(t.repo, loader as unknown as ProvidersConfigLoader);
    pool.observeQuota("m1", [{ window: "weekly", usedRatio: 0.9, resetsAt: null, status: "ok", observedAt: new Date().toISOString() }]);
    pool.syncConfig();
    expect(pool.getState("m1")!.quota).toHaveLength(1);
    codexHome = "/homes/two";
    pool.syncConfig();
    expect(pool.getState("m1")!.quota).toEqual([]);
  });

  it("hands off a model-scoped limit without cooling the account down", async () => {
    const limited: AdapterContract = {
      ...fakeAdapter("codex-cli"),
      buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", "process.exitCode = 1"], cwd }),
      classifyError: () => ({ errorClass: "rate_limit", retryAfterSec: 600, matchedRule: "quota", summary: "q", modelScoped: true })
    };
    const t = setup([limited, fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await vi.waitFor(() => expect(t.repo.getTask(task.id)!.status).toBe("done"), { timeout: 40_000 });
    expect(t.repo.listTaskRuns(task.id).map((r) => r.membershipId)).toEqual(["m1", "m2"]);
    expect(t.pool.getState("m1")!.cooldownUntil).toBeNull();
  });

  it("uses the new CLI's model when a diff comment fix moves to another account", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.1 }), fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    t.pool.markCooldown("m1", 600, "429");
    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix" });
    const { run } = await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    await t.finished(task.id);
    const tier = t.routed(task.id).tier as "balanced";
    expect(run.provider).toBe("claude-code");
    expect(run.model).toBe(t.routingConfigLoader.getConfig().tierModels["claude-code"]![tier]);
  });

  it("saves score, tier and effort for every run", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.1 }), fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix" });
    await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    await t.finished(task.id);
    const rows = t.usageRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ score: expect.any(Number), tier: expect.any(String), effort: expect.any(String), input_tokens: 10 });
    expect(rows[1]).toMatchObject({ score: rows[0]!.score, tier: rows[0]!.tier });
  });
});
