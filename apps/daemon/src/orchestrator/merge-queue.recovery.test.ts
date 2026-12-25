import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { MergeQueue } from "./merge-queue.js";
import type { Playbooks } from "./playbooks.js";
import { reconcileOnStartup } from "./reconcile.js";
import { cleanup, git, setup, setupConflict } from "./merge-queue.test.setup.js";

afterEach(cleanup);

describe("MergeQueue: leftovers, failures and restarts", { timeout: 60_000 }, () => {
  it("keeps the worktree and branch when commits were added while testing", async () => {
    const { repo, root, task, mainFiles, land } = await setup({
      verify: () => `const cp = require("child_process"); require("fs").writeFileSync("late.txt", "late");
        cp.execFileSync("git", ["add", "late.txt"]); cp.execFileSync("git", ["commit", "-m", "late"]);`
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(mainFiles()).toContain("a.txt");
    expect(mainFiles()).not.toContain("late.txt");
    expect(repo.getTask(a.id)).toMatchObject({ status: "needs_approval", worktreePath: a.worktreePath });
    expect(git(root, "log", "--format=%s", a.branchName!)).toContain("late");
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringMatching(/added while/), payload: { retry: true } });
  });

  it("rejects conflict markers from a merge the worker committed itself", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    const a = await task({ "README.md": "a\n" });
    git(a.worktreePath!, "commit", "-am", "worker");
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    const before = mainHead();
    expect(() => git(a.worktreePath!, "merge", "main")).toThrow();
    git(a.worktreePath!, "commit", "-am", "bad merge");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringMatching(/conflict markers.*README\.md/s), payload: {} });
  });

  it("lands a file that documents conflict markers", async () => {
    const { repo, task, mainFiles, land } = await setup();
    const a = await task({ "doc.md": "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("doc.md");
  });

  it("holds back an edit of a bootstrapped file, but not an untouched copy or the rendered env file", async () => {
    const { repo, root, task, land, mainHead } = await setup({ bootstrap: { copy: ["shared.json"] }, envTemplate: "env.example" });
    fs.writeFileSync(path.join(root, "shared.json"), "root\n");
    fs.writeFileSync(path.join(root, "env.example"), "A=1\n");
    git(root, "add", "."); git(root, "commit", "-m", "shared");
    const a = await task({ "a.txt": "a\n", ".env": "PORT=1\n", "shared.json": "root\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");

    const before = mainHead();
    const b = await task({ "b.txt": "b\n", "shared.json": "worker\n" });
    await land(b);
    expect(mainHead()).toBe(before);
    expect(fs.readFileSync(path.join(b.worktreePath!, "shared.json"), "utf8")).toBe("worker\n");
    expect(repo.listInboxItems({ taskId: b.id })[0]).toMatchObject({ detail: expect.stringContaining("shared.json"), payload: { retry: true } });
  });

  it("reports an ignored denied file that is dropped with the worktree", async () => {
    const { repo, root, task, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".env\ncache/\n");
    const a = await task({ "a.txt": "a\n", ".env": "S=1\n" });
    fs.mkdirSync(path.join(a.worktreePath!, "cache"));
    fs.writeFileSync(path.join(a.worktreePath!, "cache", "x"), "x");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toMatch(/Not merged.*: \.env$/);
  });

  it("holds back links the worker created, but not the bootstrapped ones", async () => {
    const { repo, orchestrator, root, dir, task, land, mainFiles } = await setup({ bootstrap: { link: ["shared"] } });
    const target = path.join(dir, "target");
    for (const folder of [target, path.join(root, "shared")]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "x.txt"), "x\n");
    }
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "/shared/x.txt\n");
    const a = await task({ "a.txt": "a\n" });
    fs.symlinkSync(path.join(root, "shared"), path.join(a.worktreePath!, "shared"), "junction");
    const link = path.join(a.worktreePath!, "linked");
    fs.symlinkSync(target, link, "junction");
    await land(a);
    const [item] = repo.listInboxItems({ taskId: a.id });
    expect(item).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/symbolic links[^]*\nlinked$/) });
    expect(mainFiles()).not.toContain("a.txt");

    fs.rmSync(link);
    await orchestrator.resolveInboxItem(item!.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("a.txt");
    expect(fs.readFileSync(path.join(target, "x.txt"), "utf8")).toBe("x\n");
  });

  it("saves files that appear while the merge is tested before it deletes the worktree", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); fs.writeFileSync('out/late.txt', 'late'); fs.writeFileSync('README.md', 'edited'); fs.rmSync('a.txt')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    const saved = path.join(dataDir, "leftovers", a.id);
    expect(fs.readFileSync(path.join(saved, "out", "late.txt"), "utf8")).toBe("late");
    expect(fs.readFileSync(path.join(saved, "README.md"), "utf8")).toBe("edited");
    expect(mainFiles()).not.toContain("out/late.txt");
    expect(repo.listEventsByTask(a.id).at(-1)).toMatchObject({ type: "merge.completed", payload: { summary: expect.stringContaining(saved) } });
  });

  it("keeps the worktree when such files are too large to be copied", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      maxLeftoverBytes: 10,
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); for (const n of [1, 2, 3]) fs.writeFileSync('out/' + n, 'late')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(mainFiles()).toContain("a.txt");
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: a.worktreePath, portBase: null });
    expect(fs.readdirSync(path.join(a.worktreePath!, "out"))).toEqual(["1", "2", "3"]);
    expect(fs.existsSync(path.join(dataDir, "leftovers"))).toBe(false);
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toContain(a.worktreePath);
    expect(summary).toContain("out/1");
  });

  it("names the files the tests left when a retry would commit them", async () => {
    const { repo, root, task, land } = await setup({ verify: () => "require('fs').writeFileSync('junk.txt', '')" });
    const a = await task({ "README.md": "a\n" });
    fs.writeFileSync(path.join(root, "README.md"), "mine\n");
    await land(a);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/delete or restore[^]*\njunk\.txt/) });
  });

  it("names the files the tests left when they fail", async () => {
    const { repo, task, land } = await setup({
      verify: () => "require('fs').writeFileSync('junk.txt', ''); console.log('x'.repeat(5000) + 'BOOM-42'); process.exit(1)"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    const { detail } = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(detail).toMatch(/delete or restore[^]*\njunk\.txt/);
    expect(detail).toContain("BOOM-42");
  });

  it("tells the user not to delete a dirty submodule, and does not land its removal", async () => {
    const { repo, root, dir, orchestrator, task, land, mainHead, mainFiles } = await setup();
    const origin = path.join(dir, "origin");
    git(root, "clone", "-q", root, origin);
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    git(root, "commit", "-m", "submodule");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    git(a.worktreePath!, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    fs.writeFileSync(path.join(a.worktreePath!, "sub", "README.md"), "edit\n");
    await land(a);
    const dirty = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(dirty).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/Submodules\.[^]*do not delete them[^]*\nsub$/) });

    fs.rmSync(path.join(a.worktreePath!, "sub"), { recursive: true, force: true });
    await orchestrator.resolveInboxItem(dirty.id, "approved");
    await land(a);
    expect(mainHead()).toBe(before);
    const removed = repo.listInboxItems({ taskId: a.id }).find((item) => item.status === "pending")!;
    expect(removed).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/remove these submodules[^]*\nsub$/) });

    // Exactly what the item says.
    git(a.worktreePath!, "checkout", "main", "--", ".gitmodules", "sub");
    await orchestrator.resolveInboxItem(removed.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "sub"]));
  });

  it("reports a landing that hangs in the user's hook as a task event", async () => {
    const { repo, root, task, land } = await setup({ landWarningMs: 300 });
    fs.writeFileSync(path.join(root, ".git", "hooks", "post-merge"), "#!/bin/sh\nsleep 2\n", { mode: 0o755 });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")!.payload.summary).toMatch(/post-merge/);
  });

  it("keeps the worktree when such files cannot be saved", async () => {
    const { repo, dataDir, task, land } = await setup({ verify: () => "require('fs').writeFileSync('late.txt', 'late')" });
    fs.writeFileSync(path.join(dataDir, "leftovers"), "in the way");
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ payload: { retry: true }, detail: expect.stringContaining("could not be saved") });
    expect(fs.readFileSync(path.join(a.worktreePath!, "late.txt"), "utf8")).toBe("late");
  });

  it("keeps an ignored repository that holds commits of its own", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "ignored/\n");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const nested = path.join(a.worktreePath!, "ignored", "nested");
    git(root, "clone", "-q", root, nested);
    git(nested, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.existsSync(path.join(nested, "README.md"))).toBe(true);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringContaining("ignored/nested"), payload: { retry: true } });
  });

  it.each(["pre-commit", "pre-merge-commit"])("opens a retry item, not an agent item, when the %s hook fails", async (name) => {
    const { repo, root, task, mainHead, land } = await setup();
    const a = await task({ "a.txt": "a\n" });
    fs.writeFileSync(path.join(root, "main.txt"), "m\n");
    git(root, "add", "."); git(root, "commit", "-m", "main");
    const before = mainHead();
    fs.writeFileSync(path.join(root, ".git", "hooks", name), "#!/bin/sh\necho HOOK-9; exit 1\n", { mode: 0o755 });
    await land(a);
    expect(mainHead()).toBe(before);
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item.payload).toEqual({ retry: true });
    for (const part of ["HOOK-9", a.worktreePath!]) expect(item.detail).toContain(part);
  });

  it("does not remember the failed check of a task that was stopped while it ran", async () => {
    const record = vi.fn();
    const { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, task } = await setup({
      verify: (d) => `require("fs").writeFileSync(${JSON.stringify(path.join(d, "started"))}, ""); setTimeout(() => process.exit(1), 1500);`,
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
    await queue.whenIdle(workspace.id);
    expect(record).not.toHaveBeenCalled();
  });

  it("takes a waiting task out of the queue when it is stopped", async () => {
    const { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, task, mainFiles } = await setup({
      verify: (d) => `require("fs").writeFileSync(${JSON.stringify(path.join(d, "started"))}, ""); setTimeout(() => {}, 1500);`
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
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.getTask(b.id)!.status).toBe("ready_to_merge");
    expect(mainFiles()).not.toContain("b.txt");
  });

  it("keeps the user's uncommitted edit, and an approval retries without an agent", async () => {
    const { repo, root, orchestrator, prompts, task, mainHead, land } = await setup();
    const a = await task({ "README.md": "a\n" });
    const before = mainHead();
    fs.writeFileSync(path.join(root, "README.md"), "mine\n");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("mine\n");
    expect(repo.getTask(a.id)!.status).toBe("needs_approval");
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item.payload).toEqual({ retry: true });
    for (const part of ["README.md", "approve", root]) expect(item.detail).toContain(part);

    git(root, "checkout", "README.md");
    const { task: approved } = await orchestrator.resolveInboxItem(item.id, "approved");
    expect(approved.status).toBe("ready_to_merge");
    expect(prompts).toEqual([]);
    expect(repo.listTaskRuns(a.id)).toEqual([]);
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
  });

  it("hands an approved conflict to the agent, then lands on a second enqueue", async () => {
    const { repo, workspace, orchestrator, prompts, seenFile, land, waitForStatus, b, item } = await setupConflict();
    await orchestrator.resolveInboxItem(item.id, "approved");
    await waitForStatus(b, "ready_to_merge");
    expect(fs.readFileSync(seenFile, "utf8")).toContain("<<<<<<<");
    expect(prompts[0]).toContain("Clean Handoff");
    expect(prompts[0]).toContain("README.md");
    expect(prompts[0]).toContain("without conflict markers");
    await land(b);
    expect(repo.getTask(b.id)!.status).toBe("done");
    expect(fs.readFileSync(path.join(workspace.rootPath, "README.md"), "utf8")).toBe("a and b\n");
  });

  it("fails a rejected conflict and keeps its worktree", async () => {
    const { repo, orchestrator, b, item } = await setupConflict();
    await orchestrator.resolveInboxItem(item.id, "rejected");
    expect(repo.getTask(b.id)!.status).toBe("failed");
    expect(fs.existsSync(b.worktreePath!)).toBe(true);
  });

  it("does not land a task that was stopped while it was being tested", async () => {
    const { repo, queue, workspace, orchestrator, dir, task, mainHead } = await setup({
      verify: (d) => `require("fs").writeFileSync("junk.txt", ""); require("fs").writeFileSync(${JSON.stringify(path.join(d, "started"))}, ""); setTimeout(() => {}, 1500);`
    });
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    queue.enqueue(a.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    expect(await orchestrator.stopTask(a.id)).toBe(true);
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
