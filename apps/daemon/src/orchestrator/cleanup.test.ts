import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";
import { RunOrchestrator } from "./run-orchestrator.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

type Harness = Awaited<ReturnType<typeof setup>>;
const marker = (h: Harness, task: Task) => path.join(h.dataDir, "worktrees", h.workspace.id, `${task.id}.remove`);
const remove = (h: Harness, task: Task) => h.orchestrator.removeTaskWorktree(task.id, null);

/** What `git worktree remove` leaves behind when Windows refuses to delete a file half way. */
function halfRemove(h: Harness, task: Task, keepPointer = false): void {
  fs.rmSync(path.join(h.root, ".git", "worktrees", task.id), { recursive: true, force: true });
  if (!keepPointer) fs.rmSync(path.join(task.worktreePath!, ".git"));
}

describe("work folder cleanup", () => {
  it("closes the task's terminal before removing the folder", async () => {
    const h = await setup();
    const task = await h.task({});
    const calls: string[] = [];
    const real = h.worktreeManager.removeWorktree.bind(h.worktreeManager);
    vi.spyOn(h.worktreeManager, "removeWorktree").mockImplementation((...args) => {
      calls.push("removeWorktree");
      return real(...args);
    });
    const orchestrator = new RunOrchestrator({
      repo: h.repo, worktreeManager: h.worktreeManager, dataDir: h.dataDir,
      closeTerminals: async (id) => void calls.push(`closeTerminals ${id}`)
    });
    await orchestrator.removeTaskWorktree(task.id, null);
    expect(calls).toEqual([`closeTerminals ${task.id}`, "removeWorktree"]);
  });

  it("removes what a half-finished removal left on disk", async () => {
    const h = await setup();
    const task = await h.task({ "left.txt": "x" });
    halfRemove(h, task);
    await remove(h, task);
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(fs.existsSync(marker(h, task))).toBe(false);
    expect(h.repo.getTask(task.id)!.worktreePath).toBeNull();
  });

  it("finishes a removal that left a .git file pointing nowhere", async () => {
    const h = await setup();
    const task = await h.task({ "left.txt": "x" });
    halfRemove(h, task, true);
    await remove(h, task);
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(git(h.root, "branch", "--list", "acp/*")).toBe("");
  });

  it("does not follow a link into the repository", async () => {
    const h = await setup();
    const task = await h.task({});
    fs.mkdirSync(path.join(h.root, "src"));
    fs.writeFileSync(path.join(h.root, "src", "keep.txt"), "mine");
    fs.symlinkSync(path.join(h.root, "src"), path.join(task.worktreePath!, "linked"), "junction");
    halfRemove(h, task);
    await remove(h, task);
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(fs.readFileSync(path.join(h.root, "src", "keep.txt"), "utf8")).toBe("mine");
  });

  it("does not delete a folder outside the work folders", async () => {
    const h = await setup();
    const task = await h.task({});
    const outside = path.join(h.dir, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "mine");
    h.repo.setTaskWorktree(task.id, outside, "");
    await remove(h, task);
    expect(fs.existsSync(path.join(outside, "keep.txt"))).toBe(true);
  });

  it("never removes a workspace folder, even an empty one", async () => {
    const h = await setup();
    const root = path.join(h.dataDir, "worktrees");
    fs.mkdirSync(path.join(root, "ws_0000000a"), { recursive: true });
    fs.mkdirSync(path.join(root, "ws_0000000b", "task_0000000b"), { recursive: true });
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(root, "ws_0000000a"))).toBe(true);
    expect(fs.existsSync(path.join(root, "ws_0000000b"))).toBe(true);
    expect(fs.existsSync(path.join(root, "ws_0000000b", "task_0000000b"))).toBe(false);
  });

  it("keeps unknown folders that are a repository, and every folder a task points at", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    fs.rmSync(path.join(task.worktreePath!, ".git"));
    const stray = path.join(h.dataDir, "worktrees", h.workspace.id, "task_0000000c");
    fs.mkdirSync(path.join(stray, ".git"), { recursive: true });
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("does not sweep through a linked workspace folder", async () => {
    const h = await setup();
    const elsewhere = path.join(h.dir, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "task_0000000d"), { recursive: true });
    fs.mkdirSync(path.join(h.dataDir, "worktrees"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(h.dataDir, "worktrees", "ws_0000000d"), "junction");
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(elsewhere, "task_0000000d"))).toBe(true);
  });

  it("finishes a marked removal on the next start", async () => {
    const h = await setup();
    const task = await h.task({ "left.txt": "x" });
    vi.spyOn(h.worktreeManager, "removeWorktree").mockRejectedValueOnce(new Error("Permission denied"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await remove(h, task);
    expect(fs.existsSync(marker(h, task))).toBe(true);
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("starts no further marked removal once everything is being stopped", async () => {
    const h = await setup();
    const tasks = [await h.task({}), await h.task({})];
    for (const task of tasks) fs.writeFileSync(marker(h, task), "");
    let release!: () => void;
    const removal = vi.spyOn(h.worktreeManager, "removeWorktree")
      .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const retried = h.orchestrator.retryPendingRemovals();
    await vi.waitFor(() => expect(removal).toHaveBeenCalled(), { timeout: 10_000 });
    const stopped = h.orchestrator.stopAll();
    release();
    await Promise.all([retried, stopped]);
    expect(removal).toHaveBeenCalledTimes(1);
    expect(tasks.filter((task) => fs.existsSync(marker(h, task)))).toHaveLength(1);
  });

  it("only sweeps folders named like the ones it creates", async () => {
    const h = await setup();
    const root = path.join(h.dataDir, "worktrees");
    const foreign = [["ws_0000000a", "src"], ["ws_0000000a", "task_notes"], ["my-project", "task_0000000a"]]
      .map((parts) => path.join(root, ...parts));
    for (const dir of foreign) fs.mkdirSync(dir, { recursive: true });
    await h.orchestrator.retryPendingRemovals();
    expect(foreign.filter((dir) => !fs.existsSync(dir))).toEqual([]);
  });

  it("never sweeps a registered checkout or anything inside one", async () => {
    const h = await setup();
    const root = path.join(h.dataDir, "worktrees");
    const checkout = path.join(root, "ws_0000000a", "task_0000000a");
    const inside = path.join(root, "ws_0000000b", "task_0000000b");
    for (const dir of [checkout, inside]) fs.mkdirSync(dir, { recursive: true });
    h.repo.createWorkspace({ name: "a", rootPath: checkout });
    h.repo.createWorkspace({ name: "b", rootPath: path.dirname(inside) });
    await h.orchestrator.retryPendingRemovals();
    expect([checkout, inside].filter((dir) => !fs.existsSync(dir))).toEqual([]);
  });

  it("keeps a folder with a file changed after its removal failed", async () => {
    const h = await setup();
    const task = await h.task({});
    vi.spyOn(h.worktreeManager, "removeWorktree").mockRejectedValueOnce(new Error("Permission denied"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await remove(h, task);
    const edited = path.join(task.worktreePath!, "src", "new.txt");
    fs.mkdirSync(path.dirname(edited));
    fs.writeFileSync(edited, "mine");
    const later = new Date(fs.statSync(marker(h, task)).mtimeMs + 60_000);
    fs.utimesSync(edited, later, later);
    await h.orchestrator.retryPendingRemovals();
    expect(fs.readFileSync(edited, "utf8")).toBe("mine");
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("dates the removal mark at the failure, so what the removal itself touched does not count", async () => {
    const h = await setup();
    const task = await h.task({ "left.txt": "x" });
    vi.spyOn(h.worktreeManager, "removeWorktree").mockImplementationOnce(async () => {
      // As if the removal had started long before the file was written.
      fs.utimesSync(marker(h, task), new Date(0), new Date(0));
      throw new Error("Permission denied");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await remove(h, task);
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
  });

  it("keeps a folder that was kept on purpose", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    h.repo.updateTaskStatus(task.id, "done");
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
  });

  it("leaves no mark on a folder it refused to remove for its commits", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    git(task.worktreePath!, "add", ".");
    git(task.worktreePath!, "commit", "-m", "work");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await remove(h, task);
    expect(fs.existsSync(task.worktreePath!)).toBe(true);
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("drops the removal mark when an agent works in the folder again", async () => {
    const h = await setup();
    const task = await h.task({});
    h.repo.updateTaskStatus(task.id, "failed");
    fs.writeFileSync(marker(h, task), "");
    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "go on" });
    await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("ignores a workspace whose folder is gone", async () => {
    const h = await setup();
    const task = await h.task({});
    fs.writeFileSync(marker(h, task), "");
    fs.rmSync(h.root, { recursive: true, force: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(h.orchestrator.retryPendingRemovals()).resolves.toBeUndefined();
    expect(fs.existsSync(task.worktreePath!)).toBe(true);
  });
});

const TOKEN = "c".repeat(64);
const discard = (h: Harness, id: string) =>
  createDaemonApp({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktreeManager, token: TOKEN, dataDir: h.dataDir })
    .app.request(`http://127.0.0.1:4000/api/tasks/${id}/discard`, { method: "POST", headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${TOKEN}` } });
const commit = (task: Task) => {
  git(task.worktreePath!, "add", ".");
  git(task.worktreePath!, "commit", "-m", "work");
};

describe("discarding a task", () => {
  it("deletes the folder and branch of a failed task with commits", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    commit(task);
    h.repo.updateTaskStatus(task.id, "failed");
    const res = await discard(h, task.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { task: Task }).task).toMatchObject({ status: "failed", worktreePath: null, branchName: null });
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(git(h.root, "branch", "--list", "acp/*")).toBe("");
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("refuses while the task runs", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    for (const status of ["running", "queued", "verifying"] as const) {
      h.repo.updateTaskStatus(task.id, status);
      expect((await discard(h, task.id)).status).toBe(409);
    }
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
  });

  it("refuses while queued for merge", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    h.repo.setMergeQueuedAt(task.id, new Date().toISOString());
    expect((await discard(h, task.id)).status).toBe(409);
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
  });

  it("answers 404 for an unknown task and 409 for one without files", async () => {
    const h = await setup();
    const task = await h.task({});
    expect((await discard(h, "task_nope")).status).toBe(404);
    await remove(h, task);
    expect((await discard(h, task.id)).status).toBe(409);
  });

  it("waits for a check in progress and refuses what starts meanwhile", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    h.repo.updateTaskStatus(task.id, "failed");
    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "work.txt", startLine: 1, endLine: 1, body: "go on" });
    let finish!: () => void;
    const busy = h.orchestrator.runExclusive(task.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    const discarded = h.orchestrator.discardTask(task.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fs.existsSync(task.worktreePath!)).toBe(true);
    finish();
    await busy;
    await Promise.resolve();
    await expect(h.orchestrator.runDiffCommentFix(task.id, comment.id)).rejects.toThrow("busy");
    await expect(h.orchestrator.steerTask(task.id, "go")).rejects.toThrow();
    await discarded;
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
  });

  it("refuses once a fix run has started", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    h.repo.updateTaskStatus(task.id, "failed");
    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "work.txt", startLine: 1, endLine: 1, body: "go on" });
    const fix = h.orchestrator.runDiffCommentFix(task.id, comment.id);
    await expect(h.orchestrator.discardTask(task.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await fix;
  });

  it("closes the task's open approval", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    const item = h.orchestrator.openInbox(task.id, null, "verification_failed", "Checks failed", "tests", {});
    await h.orchestrator.discardTask(task.id);
    expect(h.repo.getInboxItem(item.id)!.status).toBe("rejected");
    expect(h.repo.getTask(task.id)!.status).toBe("failed");
  });

  it("removes links before the folder", async () => {
    const h = await setup({ bootstrap: { link: ["shared"] } });
    const task = await h.task({});
    fs.mkdirSync(path.join(h.root, "shared"));
    fs.writeFileSync(path.join(h.root, "shared", "keep.txt"), "mine");
    const link = path.join(task.worktreePath!, "shared");
    fs.symlinkSync(path.join(h.root, "shared"), link, "junction");
    const real = h.worktreeManager.removeWorktree.bind(h.worktreeManager);
    let linked: boolean | undefined;
    vi.spyOn(h.worktreeManager, "removeWorktree").mockImplementation((...args) => {
      linked = fs.existsSync(link);
      return real(...args);
    });
    await h.orchestrator.discardTask(task.id);
    expect(linked).toBe(false);
    expect(fs.readFileSync(path.join(h.root, "shared", "keep.txt"), "utf8")).toBe("mine");
  });

  it("records task.discarded", async () => {
    const h = await setup();
    const task = await h.task({});
    await h.orchestrator.discardTask(task.id);
    expect(h.repo.listEventsByTask(task.id).map((event) => event.type)).toContain("task.discarded");
    // Deleting is the user's own doing: the lead must not be woken to redo the task.
    expect(h.settled).toEqual([]);
  });

  it("keeps a merged task done when its folder is cleaned up", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    commit(task);
    h.repo.updateTaskStatus(task.id, "done");
    await expect(h.orchestrator.discardTask(task.id)).resolves.toMatchObject({ status: "done", worktreePath: null });
  });

  it("reports an error when the folder cannot be deleted", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    vi.spyOn(h.worktreeManager, "removeWorktree").mockRejectedValueOnce(new Error("Permission denied"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await discard(h, task.id);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("could not be deleted");
    // Not mergeable any more, as part of it may be gone, and still there to delete again.
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "failed", worktreePath: task.worktreePath });
    expect(h.repo.listEventsByTask(task.id).map((event) => event.type)).not.toContain("task.discarded");
    expect((await discard(h, task.id)).status).toBe(200);
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
  });

  it("can be repeated when the branch could not be deleted and the folder is already gone", async () => {
    const h = await setup({ bootstrap: { link: ["shared"] } });
    const task = await h.task({ "work.txt": "x" });
    commit(task);
    const lock = path.join(h.root, ".git", "refs", "heads", `${task.branchName}.lock`);
    fs.writeFileSync(lock, "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await discard(h, task.id)).status).toBe(409);
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(h.repo.getTask(task.id)).toMatchObject({ worktreePath: task.worktreePath, branchName: task.branchName });
    fs.rmSync(lock);
    expect((await discard(h, task.id)).status).toBe(200);
    expect(git(h.root, "branch", "--list", "acp/*")).toBe("");
  });

  it("is finished as a discard after the daemon stopped in the middle of it", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    commit(task);
    const item = h.orchestrator.openInbox(task.id, null, "verification_failed", "Checks failed", "tests", {});
    // Never settles, like a daemon that is gone.
    let release!: () => void;
    const stopped = vi.spyOn(h.worktreeManager, "removeWorktree")
      .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const abandoned = h.orchestrator.discardTask(task.id).catch(() => {});
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled());
    await new RunOrchestrator({ repo: h.repo, worktreeManager: h.worktreeManager, dataDir: h.dataDir }).retryPendingRemovals();
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
    expect(git(h.root, "branch", "--list", "acp/*")).toBe("");
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "failed", worktreePath: null });
    expect(h.repo.getInboxItem(item.id)!.status).toBe("rejected");
    expect(h.repo.listEventsByTask(task.id).map((event) => event.type)).toContain("task.discarded");
    expect(fs.existsSync(marker(h, task))).toBe(false);
    // Only for the teardown, which waits for the first daemon's work.
    release();
    await abandoned;
  });

  /** A discard the daemon could not finish, with the branch and folder still there. */
  async function failedDiscard() {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    git(task.worktreePath!, "add", ".");
    vi.spyOn(h.worktreeManager, "removeWorktree").mockRejectedValueOnce(new Error("Permission denied"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(h.orchestrator.discardTask(task.id)).rejects.toMatchObject({ code: "CONFLICT" });
    const head = git(h.root, "rev-parse", task.branchName!).trim();
    return { h, task, head };
  }

  it("keeps folder and branch when a commit was made after the discard failed", async () => {
    const { h, task } = await failedDiscard();
    // From what was already staged: no file in the folder gets a newer date.
    git(task.worktreePath!, "commit", "-m", "later");
    await h.orchestrator.retryPendingRemovals();
    expect(git(h.root, "log", "-1", "--format=%s", task.branchName!).trim()).toBe("later");
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("keeps folder and branch when the mark records no branch head", async () => {
    const { h, task } = await failedDiscard();
    fs.writeFileSync(marker(h, task), "discard");
    await h.orchestrator.retryPendingRemovals();
    expect(git(h.root, "branch", "--list", "acp/*")).not.toBe("");
    expect(fs.existsSync(task.worktreePath!)).toBe(true);
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });

  it("keeps the confirmed branch head in the mark when the replay fails too", async () => {
    const { h, task, head } = await failedDiscard();
    expect(fs.readFileSync(marker(h, task), "utf8").split(" ")[1]).toBe(head);
    vi.spyOn(h.worktreeManager, "removeWorktree").mockRejectedValueOnce(new Error("Permission denied"));
    await h.orchestrator.retryPendingRemovals();
    expect(fs.readFileSync(marker(h, task), "utf8").split(" ")[1]).toBe(head);
    await h.orchestrator.retryPendingRemovals();
    expect(git(h.root, "branch", "--list", "acp/*")).toBe("");
    expect(fs.existsSync(task.worktreePath!)).toBe(false);
  });

  it("finishes a discard whose branch is already gone", async () => {
    const { h, task } = await failedDiscard();
    git(h.root, "worktree", "remove", "--force", task.worktreePath!);
    git(h.root, "branch", "-D", task.branchName!);
    await h.orchestrator.retryPendingRemovals();
    expect(h.repo.getTask(task.id)).toMatchObject({ worktreePath: null });
    expect(fs.existsSync(marker(h, task))).toBe(false);
  });
});
