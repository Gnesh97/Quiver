import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { planDag, WorktreeManager, type ProvidersConfigLoader } from "@acp/core";
import type { AdapterContract, ProviderMembershipConfig, SpecPayload, Task } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createDaemonApp } from "../server/app.js";
import { SpecEngine } from "../spec/spec-engine.js";
import { readRunLogs } from "../storage/jsonl-logger.js";
import { DagScheduler } from "./dag-scheduler.js";
import { ProviderPool } from "./provider-pool.js";
import { reconcileOnStartup } from "./reconcile.js";
import { daemonPrivatePaths, RunOrchestrator } from "./run-orchestrator.js";
import { copyTemplateRepo } from "./test-git-template.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function setup(opts: { concurrencyLimit?: number } = {}) {
  const repoDir = tmpDir("acp-dag-");
  copyTemplateRepo(repoDir);
  const dataDir = tmpDir("acp-dag-data-");
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  cleanups.push(() => void db.close());
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });

  // Each agent stays alive until the test creates its release file.
  const releaseFile = (taskId: string) => path.join(dataDir, `release-${taskId}`);
  const adapter = {
    id: "codex-cli",
    binary: process.execPath,
    capabilities: { supportsJsonStream: false, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false },
    buildCommand: ({ cwd }: { cwd: string }) => ({
      command: process.execPath,
      args: ["-e", `console.log(process.env.ACP_PORT); console.log(process.env.ACP_TEST_DB);
        setInterval(() => require("fs").existsSync(${JSON.stringify(releaseFile(path.basename(cwd)))}) && process.exit(0), 20);`],
      cwd
    }),
    classifyError: (text: string) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;

  let providerPool: ProviderPool | undefined;
  if (opts.concurrencyLimit) {
    const member: ProviderMembershipConfig = { id: "m1", adapter: "codex-cli", label: "m1", binary: process.execPath,
      priority: 1, concurrencyLimit: opts.concurrencyLimit, windowLimit: 100, windowDurationSec: 60, enabled: true };
    const loader = { getConfig: () => ({ memberships: [member], maxHandoffs: 0, errorRules: {}, quota: { criticalRatio: 0.85, minHeadroomGain: 0.2 } }), getMembership: () => member };
    providerPool = new ProviderPool(repo, loader as unknown as ProvidersConfigLoader);
  }
  const worktreeManager = new WorktreeManager();
  const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir, providerPool, resolveAdapter: () => adapter });
  const scheduler = new DagScheduler({ repo, orchestrator, worktreeManager });
  cleanups.push(async () => { await scheduler.stop(); await orchestrator.stopAll(); });

  const nodes = [
    { key: "a", title: "a", prompt: "do a", files: ["a.ts"], dependsOn: [], profile: "spec_feature" as const },
    { key: "b", title: "b", prompt: "do b", files: ["b.ts"], dependsOn: [], profile: "spec_feature" as const },
    { key: "c", title: "c", prompt: "do c", files: ["c.ts"], dependsOn: ["a", "b"], profile: "spec_feature" as const }
  ];
  const payload: SpecPayload = {
    status: "approved", request: "add export", chatSessionId: null,
    draft: { summary: "s", design: "d", acceptanceCriteria: ["exports CSV"], affectedModules: [] },
    review: { edgeCases: [], costRisks: [], finalSpec: "THE FINAL SPEC",
      assumptions: [{ id: "a1", kind: "objection", statement: "format?", severity: "high", redFlag: true, rationale: "r" }], tasks: nodes },
    plan: planDag(nodes), resolutions: { a1: "CSV only" }, taskIds: {},
    architectMembershipId: null, skepticMembershipId: null, sameMembershipFallback: false, error: null
  };
  const spec = repo.createArtifact({ taskId: null, workspaceId: workspace.id, kind: "spec", title: "spec", payload });

  const release = async (task: Task) => {
    fs.writeFileSync(releaseFile(task.id), "");
    await vi.waitFor(() => expect(repo.getTask(task.id)!.status).toBe("done"), { timeout: 40_000, interval: 20 });
  };
  const statuses = (tasks: Task[]) => tasks.map((t) => repo.getTask(t.id)!.status);
  return { repo, scheduler, orchestrator, workspace, spec, repoDir, dataDir, worktreeManager, release, releaseFile, statuses };
}

describe("DagScheduler", () => {
  it("materializes each node once, with mapped dependencies and a self-contained prompt", async () => {
    const { repo, scheduler, spec } = await setup();
    const [a, b, c] = scheduler.materialize(spec);
    expect(c!.dependsOn).toEqual([a!.id, b!.id]);
    for (const part of ["do c", "THE FINAL SPEC", "exports CSV", "format?", "CSV only"]) expect(c!.prompt).toContain(part);
    // Long specs are cut at the end, so the task's scope and the user's answers come first.
    const order = ["do c", "Do only this task.", "c.ts", "CSV only", "# Spec", "THE FINAL SPEC"].map((part) => c!.prompt.indexOf(part));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order).not.toContain(-1);
    expect(c).toMatchObject({ status: "queued", specArtifactId: spec.id, profile: "spec_feature" });
    expect(repo.getArtifact(spec.id)!.payload.taskIds).toEqual({ a: a!.id, b: b!.id, c: c!.id });
    // `spec` is now stale; the stored payload decides.
    expect(scheduler.materialize(spec).map((t) => t.id)).toEqual([a!.id, b!.id, c!.id]);
    expect(repo.listTasks()).toHaveLength(3);
  });

  it("gives every task of a spec from an issue its number", async () => {
    const { repo, scheduler, spec } = await setup();
    repo.updateArtifactPayload(spec.id, { ...(spec.payload as SpecPayload), issueNumber: 12 });
    expect(scheduler.materialize(spec).map((task) => repo.getTask(task.id)!.issueNumber)).toEqual([12, 12, 12]);
  });

  it("materializes children with the choice saved during spec review", async () => {
    const { repo, scheduler, spec } = await setup();
    const nextSelection = { mode: "pinned", primary: { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "high" }, fallback: null } as const;
    repo.updateArtifactPayload(spec.id, { ...(spec.payload as SpecPayload),
      selectionState: { selection: { mode: "auto" }, activeSlot: null, nextSelection, revision: 1 } });

    expect(scheduler.materialize(spec).map(({ id }) => repo.models.readTask(id))).toEqual(Array.from({ length: 3 }, () => ({
      selection: nextSelection, activeSlot: null, nextSelection: null, revision: 0
    })));
  });

  it("starts independent nodes in parallel and holds the dependent one", async () => {
    const { repo, scheduler, workspace, spec } = await setup();
    const [a, b, c] = scheduler.materialize(spec);
    await scheduler.tick(workspace.id);
    const [ta, tb, tc] = [a!, b!, c!].map((t) => repo.getTask(t.id)!);
    expect([ta!.status, tb!.status, tc!.status]).toEqual(["running", "running", "queued"]);
    expect(ta!.worktreePath).not.toBe(tb!.worktreePath);
    expect(ta!.portBase).not.toBe(tb!.portBase);
  });

  it("needs done parents, not ready_to_merge", async () => {
    const { repo, scheduler, workspace, spec } = await setup();
    const [a, b, c] = scheduler.materialize(spec);
    repo.updateTaskStatus(a!.id, "done");
    repo.updateTaskStatus(b!.id, "ready_to_merge");
    await scheduler.tick(workspace.id);
    expect(repo.getTask(c!.id)!.status).toBe("queued");
    repo.updateTaskStatus(b!.id, "done");
    await scheduler.tick(workspace.id);
    expect(repo.getTask(c!.id)!.status).toBe("running");
  });

  it("holds the child of a failed parent", async () => {
    const { repo, scheduler, workspace, spec } = await setup();
    const [a, b, c] = scheduler.materialize(spec);
    repo.updateTaskStatus(a!.id, "failed");
    repo.updateTaskStatus(b!.id, "done");
    await scheduler.tick(workspace.id);
    expect(repo.getTask(c!.id)!.status).toBe("queued");
  });

  it("leaves tasks queued while no membership is free", async () => {
    const { scheduler, workspace, spec, release, statuses } = await setup({ concurrencyLimit: 1 });
    const [a, b] = scheduler.materialize(spec);
    await scheduler.tick(workspace.id);
    expect(statuses([a!, b!])).toEqual(["running", "queued"]);
    await release(a!);
    await scheduler.tick(workspace.id);
    expect(statuses([b!])).toEqual(["running"]);
  });

  it("never starts a task twice under concurrent ticks", async () => {
    const { repo, scheduler, orchestrator, workspace, spec } = await setup();
    const start = vi.spyOn(orchestrator, "startTask");
    const [a, b] = scheduler.materialize(spec);
    await Promise.all([scheduler.tick(workspace.id), scheduler.tick(workspace.id), scheduler.tick(workspace.id)]);
    expect(start).toHaveBeenCalledTimes(2);
    expect([repo.listTaskRuns(a!.id).length, repo.listTaskRuns(b!.id).length]).toEqual([1, 1]);
  });

  it("skips a dirty root repository", async () => {
    const { repo, scheduler, workspace, spec, repoDir, statuses } = await setup();
    const tasks = scheduler.materialize(spec);
    fs.writeFileSync(path.join(repoDir, "untracked.txt"), "x");
    await scheduler.tick(workspace.id);
    expect(statuses(tasks)).toEqual(["queued", "queued", "queued"]);
    expect(repo.getTask(tasks[0]!.id)).toMatchObject({ failureCode: "REPO_DIRTY", failureFiles: ["untracked.txt"], failureFileCount: 1 });
    expect(repo.getTask(tasks[1]!.id)?.failureCode).toBe("REPO_DIRTY");
    expect(repo.getTask(tasks[2]!.id)?.failureCode).toBeUndefined();
    fs.renameSync(path.join(repoDir, "untracked.txt"), path.join(repoDir, "renamed.txt"));
    await scheduler.tick(workspace.id);
    expect(repo.getTask(tasks[0]!.id)?.failureFiles).toEqual(["renamed.txt"]);
  });

  it("keeps a node queued when the repo turns dirty while it is starting", async () => {
    const { repo, scheduler, workspace, spec, repoDir, worktreeManager, statuses } = await setup();
    const tasks = scheduler.materialize(spec);
    const untracked = path.join(repoDir, "untracked.txt");
    const create = worktreeManager.createWorktree.bind(worktreeManager);
    const spy = vi.spyOn(worktreeManager, "createWorktree").mockImplementation((input) => {
      fs.writeFileSync(untracked, "x");
      return create(input);
    });
    await scheduler.tick(workspace.id);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(statuses(tasks)).toEqual(["queued", "queued", "queued"]);
    expect(repo.listEventsByTask(tasks[0]!.id)).toEqual([]);
    expect(repo.getTask(tasks[0]!.id)).toMatchObject({ worktreePath: null, portBase: null });

    spy.mockRestore();
    fs.rmSync(untracked);
    await scheduler.tick(workspace.id);
    expect(statuses(tasks)).toEqual(["running", "running", "queued"]);
  });

  it("starts a node whose first start crashed right after its worktree was created", async () => {
    const { repo, scheduler, workspace, spec, repoDir, dataDir, worktreeManager } = await setup();
    const [a] = scheduler.materialize(spec);
    await worktreeManager.createWorktree({ repoPath: repoDir, baseBranch: "main", taskId: a!.id,
      worktreeRoot: path.join(dataDir, "worktrees", workspace.id) });
    await reconcileOnStartup(repo, worktreeManager);
    await scheduler.tick(workspace.id);
    expect(repo.getTask(a!.id)!.status).toBe("running");
  });

  it.each([true, false])("keeps a node queued while a leftover branch holds commits, and starts it once they are gone (worktree recorded: %s)", async (isRecorded) => {
    const { repo, scheduler, workspace, spec, repoDir, dataDir, worktreeManager } = await setup();
    const [a] = scheduler.materialize(spec);
    const { worktreePath, branchName } = await worktreeManager.createWorktree({ repoPath: repoDir, baseBranch: "main", taskId: a!.id,
      worktreeRoot: path.join(dataDir, "worktrees", workspace.id) });
    if (isRecorded) repo.setTaskWorktree(a!.id, worktreePath, branchName);
    execFileSync("git", ["commit", "--allow-empty", "-m", "work"], { cwd: worktreePath, stdio: "pipe" });
    await scheduler.tick(workspace.id);
    await scheduler.tick(workspace.id);
    expect(repo.getTask(a!.id)).toMatchObject({ status: "queued", worktreePath: isRecorded ? worktreePath : null });
    // Once, although every tick tries again.
    expect(repo.listEventsByTask(a!.id)).toEqual([expect.objectContaining({
      type: "task.warning", payload: { summary: expect.stringContaining(branchName) }
    })]);
    expect(execFileSync("git", ["log", "-1", "--format=%s", branchName], { cwd: repoDir, encoding: "utf8" }).trim()).toBe("work");

    execFileSync("git", ["merge", "-q", branchName], { cwd: repoDir, stdio: "pipe" });
    await scheduler.tick(workspace.id);
    expect(repo.getTask(a!.id)!.status).toBe("running");
  });

  it.each([false, true])("cleans up a crashed start with the config it was started with (record damaged: %s)", async (isDamaged) => {
    const { repo, scheduler, orchestrator, workspace, spec, repoDir, dataDir, worktreeManager } = await setup();
    const [a] = scheduler.materialize(spec);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
    const configure = (link: string[]) => {
      fs.writeFileSync(path.join(repoDir, ".acp.yaml"), JSON.stringify({ version: 1, bootstrap: { link } }));
      git("add", ".acp.yaml"); git("commit", "-m", "config");
    };
    fs.writeFileSync(path.join(repoDir, ".git", "info", "exclude"), "deps\n");
    fs.mkdirSync(path.join(repoDir, "deps"));
    fs.writeFileSync(path.join(repoDir, "deps", "dep.js"), "dep\n");
    configure(["deps"]);
    await scheduler.tick(workspace.id);
    await orchestrator.stopAll();
    const link = path.join(repo.getTask(a!.id)!.worktreePath!, "deps");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);

    // The daemon crashed before the run was recorded, and the user dropped the link meanwhile.
    configure([]);
    const record = path.join(dataDir, "worktrees", workspace.id, `${a!.id}.acp.json`);
    expect(daemonPrivatePaths(dataDir)).toContain(record);
    if (isDamaged) fs.writeFileSync(record, "{ not json");
    repo.updateTaskStatus(a!.id, "queued");
    const remove = worktreeManager.removeWorktree.bind(worktreeManager);
    const linkAtRemoval: boolean[] = [];
    vi.spyOn(worktreeManager, "removeWorktree").mockImplementation((...args) => {
      linkAtRemoval.push(fs.existsSync(link));
      return remove(...args);
    });
    await scheduler.tick(workspace.id);
    expect(linkAtRemoval[0]).toBe(false);
    expect(repo.getTask(a!.id)!.status).toBe("running");
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, "deps", "dep.js"), "utf8")).toBe("dep\n");
  });

  it("keeps one waiting tick while a start takes long", async () => {
    const { scheduler, orchestrator, workspace, spec } = await setup();
    scheduler.materialize(spec);
    let finish = () => {};
    const start = vi.spyOn(orchestrator, "startTask").mockImplementation(() => new Promise((_, reject) => {
      finish = () => reject(Object.assign(new Error("busy"), { code: "NO_MEMBERSHIP" }));
    }));
    const first = scheduler.tick(workspace.id);
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), { timeout: 40_000 });
    const waiting = scheduler.tick(workspace.id);
    expect(waiting).not.toBe(first);
    expect(scheduler.tick(workspace.id)).toBe(waiting);
    start.mockRejectedValue(Object.assign(new Error("busy"), { code: "NO_MEMBERSHIP" }));
    finish();
    await waiting;
    // Two tasks are ready in each of the two ticks.
    expect(start).toHaveBeenCalledTimes(4);
    expect(scheduler.tick(workspace.id)).not.toBe(waiting);
  });

  it("starts nothing after stop", async () => {
    const { scheduler, workspace, spec, statuses } = await setup();
    const tasks = scheduler.materialize(spec);
    await scheduler.stop();
    await scheduler.tick(workspace.id);
    expect(statuses(tasks)).toEqual(["queued", "queued", "queued"]);
  });

  it("survives a daemon restart with tasks still queued", async () => {
    const { repo, scheduler, spec, worktreeManager, statuses } = await setup();
    const tasks = scheduler.materialize(spec);
    expect(await reconcileOnStartup(repo, worktreeManager)).toBe(0);
    expect(statuses(tasks)).toEqual(["queued", "queued", "queued"]);
  });

  it("passes the task port and test database to the agent", async () => {
    const { repo, scheduler, workspace, spec, release } = await setup();
    const [a] = scheduler.materialize(spec);
    await scheduler.tick(workspace.id);
    await release(a!);
    const log = readRunLogs(repo.listTaskRuns(a!.id)[0]!.logPath).map((e) => e.line);
    expect(log[0]).toBe(String(repo.getTask(a!.id)!.portBase));
    expect(log[1]!.endsWith("test.db")).toBe(true);
  });

  it("materializes and starts tasks when a spec is approved over HTTP", async () => {
    const { repo, scheduler, orchestrator, workspace, spec, dataDir, worktreeManager } = await setup();
    const specEngine = { approve: () => repo.getArtifact(spec.id)! } as unknown as SpecEngine;
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, specEngine, scheduler });
    const res = await app.request(`http://127.0.0.1:4000/api/specs/${spec.id}/approve`, {
      method: "POST",
      headers: { host: "127.0.0.1:4000", authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ resolutions: {} })
    });
    expect(res.status).toBe(200);
    const { taskIds } = ((await res.json()) as { spec: { payload: SpecPayload } }).spec.payload;
    expect(Object.keys(taskIds)).toEqual(["a", "b", "c"]);
    await scheduler.tick(workspace.id);
    expect(repo.getTask(taskIds.a!)!.status).toBe("running");
  });

  it("does not approve a spec whose tasks cannot be created", async () => {
    const { repo, scheduler, orchestrator, spec, dataDir, worktreeManager } = await setup();
    repo.updateArtifactPayload(spec.id, { ...(spec.payload as SpecPayload), status: "awaiting_approval", resolutions: {} });
    const specEngine = new SpecEngine({ repo, providerPool: {} as ProviderPool, dataDir });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, specEngine, scheduler });
    const approve = () => app.request(`http://127.0.0.1:4000/api/specs/${spec.id}/approve`, {
      method: "POST",
      headers: { host: "127.0.0.1:4000", authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ resolutions: { a1: "CSV" } })
    });
    const create = vi.spyOn(repo, "updateTaskDependsOn").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect((await approve()).status).toBe(500);
    expect((repo.getArtifact(spec.id)!.payload as SpecPayload).status).toBe("awaiting_approval");
    expect(repo.listTasks()).toEqual([]);
    create.mockRestore();
    expect((await approve()).status).toBe(200);
    expect(repo.listTasks()).toHaveLength(3);
  });

  it("keeps a hand-started task waiting while the account is full, then starts it", async () => {
    const f = await setup({ concurrencyLimit: 1 });
    const first = await f.orchestrator.startOrQueue(f.workspace, "one", {});
    const second = await f.orchestrator.startOrQueue(f.workspace, "two", { issueNumber: 7 });
    const third = await f.orchestrator.startOrQueue(f.workspace, "three", {});
    expect([first.run, second.run, third.run].map(Boolean)).toEqual([true, false, false]);
    expect(f.repo.getTask(second.task.id)).toMatchObject({ status: "queued", issueNumber: 7 });
    // A preview must not block Run, or a previewed task would never reach the queue.
    expect(await f.orchestrator.previewDryRun(f.workspace, { prompt: "four" }, true)).toMatchObject({ selectedMembershipId: "m1", waits: true });
    // The lead chat starts at once or not at all, so it is not told that the task will wait.
    expect(await f.orchestrator.previewDryRun(f.workspace, { prompt: "four" })).toMatchObject({ selectedMembershipId: null, waits: false });

    // A stopped one never starts.
    expect(await f.orchestrator.stopTask(third.task.id)).toBe(true);

    fs.writeFileSync(f.releaseFile(first.task.id), "");
    await vi.waitFor(() => expect(f.repo.getTask(first.task.id)?.status).not.toBe("running"), { timeout: 10_000 });
    await f.scheduler.tick(f.workspace.id);
    expect(f.repo.getTask(second.task.id)?.status).toBe("running");
    expect(f.repo.getTask(third.task.id)?.status).toBe("failed");
  });

});
