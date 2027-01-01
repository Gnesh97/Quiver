import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import type { Playbooks } from "./playbooks.js";
import { reconcileOnStartup } from "./reconcile.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";

afterEach(cleanup);

/** Node snippet that marks started, then waits until <dir>/release appears (or 5s fallback). */
const gatedVerify = (d: string, extraBefore = "", exitCode = 0) =>
  `const fs = require("fs"); ${extraBefore} fs.writeFileSync(${JSON.stringify(path.join(d, "started"))}, "");` +
  `const gate = ${JSON.stringify(path.join(d, "release"))}; const end = Date.now() + 5000;` +
  `const t = setInterval(() => { if (fs.existsSync(gate) || Date.now() >= end) { clearInterval(t); process.exit(${exitCode}); } }, 25);`;

describe("MergeQueue: lifecycle and restarts", { timeout: 60_000 }, () => {
  it("does not remember the failed check of a task that was stopped while it ran", async () => {
    const record = vi.fn();
    const { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, task } = await setup({
      verify: (d) => gatedVerify(d, "", 1),
      playbooks: { record } as unknown as Playbooks
    });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, mergeQueue: queue });
    const a = await task({ "a.txt": "a\n" });
    queue.enqueue(a.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    const stopped = await app.request(`http://127.0.0.1:4000/api/tasks/${a.id}/stop`, {
      method: "POST", headers: { host: "127.0.0.1:4000", authorization: "Bearer t" }
    });
    expect(stopped.status).toBe(200);
    fs.writeFileSync(path.join(dir, "release"), "");
    await queue.whenIdle(workspace.id);
    expect(record).not.toHaveBeenCalled();
  });

  it("takes a waiting task out of the queue when it is stopped", async () => {
    const { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, task, mainFiles } = await setup({
      verify: (d) => gatedVerify(d)
    });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, mergeQueue: queue });
    const stop = (id: string) => app.request(`http://127.0.0.1:4000/api/tasks/${id}/stop`, {
      method: "POST", headers: { host: "127.0.0.1:4000", authorization: "Bearer t" }
    });
    const a = await task({ "a.txt": "a\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    expect((await stop(b.id)).status).toBe(200);
    expect(repo.getTask(b.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect((await stop(b.id)).status).toBe(404);
    fs.writeFileSync(path.join(dir, "release"), "");
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.getTask(b.id)!.status).toBe("ready_to_merge");
    expect(mainFiles()).not.toContain("b.txt");
  });

  it("does not land a task that was stopped while it was being tested", async () => {
    const { repo, queue, workspace, orchestrator, dir, task, mainHead } = await setup({
      verify: (d) => gatedVerify(d, 'fs.writeFileSync("junk.txt", "");')
    });
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    queue.enqueue(a.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    expect(await orchestrator.stopTask(a.id)).toBe(true);
    fs.writeFileSync(path.join(dir, "release"), "");
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.getTask(a.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")?.payload.summary).toMatch(/delete or restore[^]*\njunk\.txt/);
  });

  it("names uncommitted files after a daemon crash during the tests", async () => {
    const { repo, worktreeManager, task } = await setup();
    const a = await task({ "a.txt": "a\n" });
    await worktreeManager.commitAll(a.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(a.worktreePath!, "junk.txt"), "");
    repo.updateTaskStatus(a.id, "verifying");
    repo.setMergeQueuedAt(a.id, new Date().toISOString());
    await reconcileOnStartup(repo, worktreeManager);
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")?.payload.summary).toMatch(/\njunk\.txt$/);
  });

  it("drops a queued task that started running again", async () => {
    const { repo, queue, workspace, orchestrator, task, mainHead, waitForStatus } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const comment = repo.createDiffComment({ taskId: a.id, filePath: "a.txt", startLine: 1, endLine: 1, body: "fix" });
    queue.enqueue(a.id);
    await orchestrator.runDiffCommentFix(a.id, comment.id);
    expect(repo.getTask(a.id)!.mergeQueuedAt).toBeNull();
    await queue.whenIdle(workspace.id);
    await waitForStatus(a, "ready_to_merge");
    expect(mainHead()).toBe(before);
  });

  it("does not land a task that a manual check rejects while it waits in the queue", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { repo, queue, workspace, orchestrator, task, mainHead } = await setup({
      gate: async () => {
        markStarted();
        await pending;
        return {
          checks: [], audit: {
            reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false,
            summary: "Serious finding", findings: [{ severity: "high", summary: "Serious finding" }]
          }, riskyFiles: [], diffLineCount: 1
        };
      }
    });
    const t = await task({ "a.txt": "a\n" });
    const before = mainHead();
    const check = orchestrator.runManualVerify(t.id);
    await Promise.race([started, check]);
    // Read the manual check's result before the queue can change the task's status.
    const checkedStatus = orchestrator.runExclusive(t.id, async () => repo.getTask(t.id)!.status);
    try {
      queue.enqueue(t.id);
    } finally {
      release();
    }
    await check;
    await queue.whenIdle(workspace.id);

    expect(await checkedStatus).toBe("needs_approval");
    expect(mainHead()).toBe(before);
    expect(repo.getTask(t.id)!.status).toBe("needs_approval");
    expect(repo.getTask(t.id)!.mergeQueuedAt).toBeFalsy();
  });

  it("returns an interrupted merge to ready_to_merge on startup", async () => {
    const { repo, worktreeManager, root, task } = await setup();
    const testing = await task({ "README.md": "task\n" });
    await worktreeManager.commitAll(testing.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    await worktreeManager.startConflictMerge(testing.worktreePath!, "main");
    repo.updateTaskStatus(testing.id, "verifying");
    const waiting = await task({ "a.txt": "a\n" });
    for (const t of [testing, waiting]) repo.setMergeQueuedAt(t.id, new Date().toISOString());

    await reconcileOnStartup(repo, worktreeManager);
    for (const t of [testing, waiting]) {
      expect(repo.getTask(t.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    }
    expect(git(testing.worktreePath!, "status", "--porcelain")).toBe("");
  });

  it("keeps an agent's resolved but uncommitted merge on startup, and lands it", async () => {
    const { repo, worktreeManager, root, task, land } = await setup();
    const a = await task({ "README.md": "task\n" });
    await worktreeManager.commitAll(a.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    await worktreeManager.startConflictMerge(a.worktreePath!, "main");
    fs.writeFileSync(path.join(a.worktreePath!, "README.md"), "resolved\n");
    repo.updateTaskStatus(a.id, "verifying");
    repo.setMergeQueuedAt(a.id, new Date().toISOString());
    await reconcileOnStartup(repo, worktreeManager);
    await land(repo.getTask(a.id)!);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("resolved\n");
  });

  it("enqueues over HTTP and answers 409 or 404 otherwise", async () => {
    const { repo, queue, workspace, orchestrator, worktreeManager, dataDir, task } = await setup();
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, mergeQueue: queue });
    const post = (id: string) => app.request(`http://127.0.0.1:4000/api/tasks/${id}/enqueue-merge`, {
      method: "POST", headers: { host: "127.0.0.1:4000", authorization: "Bearer t" }
    });
    const a = await task({ "a.txt": "a\n" });
    const res = await post(a.id);
    expect(res.status).toBe(202);
    expect(((await res.json()) as { task: Task }).task).toMatchObject({ id: a.id, mergeQueuedAt: expect.any(String) });
    expect((await post(a.id)).status).toBe(409);
    expect((await post("task_none")).status).toBe(404);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect((await post(a.id)).status).toBe(409);
  });
});
