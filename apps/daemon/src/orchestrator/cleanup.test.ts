import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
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
    fs.mkdirSync(path.join(root, "ws_empty"), { recursive: true });
    fs.mkdirSync(path.join(root, "ws_old", "task_orphan"), { recursive: true });
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(root, "ws_empty"))).toBe(true);
    expect(fs.existsSync(path.join(root, "ws_old"))).toBe(true);
    expect(fs.existsSync(path.join(root, "ws_old", "task_orphan"))).toBe(false);
  });

  it("keeps unknown folders that are a repository, and every folder a task points at", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    fs.rmSync(path.join(task.worktreePath!, ".git"));
    const stray = path.join(h.dataDir, "worktrees", h.workspace.id, "task_stray");
    fs.mkdirSync(path.join(stray, ".git"), { recursive: true });
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(task.worktreePath!, "work.txt"))).toBe(true);
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("does not sweep through a linked workspace folder", async () => {
    const h = await setup();
    const elsewhere = path.join(h.dir, "elsewhere");
    fs.mkdirSync(path.join(elsewhere, "docs"), { recursive: true });
    fs.mkdirSync(path.join(h.dataDir, "worktrees"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(h.dataDir, "worktrees", "ws_link"), "junction");
    await h.orchestrator.retryPendingRemovals();
    expect(fs.existsSync(path.join(elsewhere, "docs"))).toBe(true);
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
