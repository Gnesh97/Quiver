import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyError } from "@acp/adapters";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { TASK_PROFILES, type AdapterContract, type WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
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
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "init");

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
  return { repo, pool, orchestrator, ws, messages, failedUpdates, worktrees, skillsFile };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const newCalls = (): Calls => ({ build: [], resume: [] });

describe("RunOrchestrator failover and steering", () => {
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
