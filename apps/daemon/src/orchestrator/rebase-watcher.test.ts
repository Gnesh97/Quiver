import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, WsServerMessage } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";
import { RebaseWatcher } from "./rebase-watcher.js";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

type Harness = Awaited<ReturnType<typeof setup>>;

async function watch() {
  const h = await setup();
  const sent: WsServerMessage[] = [];
  const watcher = new RebaseWatcher({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktreeManager,
    checkpoints: h.checkpoints, onBroadcast: (msg) => void sent.push(msg) });
  const moveMain = (rel: string, text: string) => {
    fs.writeFileSync(path.join(h.root, rel), text);
    git(h.root, "add", rel);
    git(h.root, "commit", "-m", `main ${rel}`);
  };
  return { ...h, watcher, sent, moveMain };
}

const state = (task: Task) => [git(task.worktreePath!, "status", "--porcelain"), git(task.worktreePath!, "rev-parse", "HEAD")];

describe("conflict watcher", () => {
  it("warns about uncommitted work that conflicts with main", async () => {
    const h = await watch();
    const task = await h.task({ "README.md": "a\n" });
    h.moveMain("README.md", "b\n");
    const before = state(task);

    await h.watcher.tick();

    const status = { status: "conflict", conflictingFiles: ["README.md"] };
    expect(h.watcher.statuses()[task.id]).toMatchObject(status);
    expect(h.sent).toEqual([{ kind: "rebase.status", taskId: task.id, status: expect.objectContaining(status) }]);
    expect(state(task)).toEqual(before);
  });

  it("checks again only after main or the branch moved", async () => {
    const h = await watch();
    await h.task({ "README.md": "a\n" });
    h.moveMain("other.txt", "x\n");
    await h.watcher.tick();
    const probe = vi.spyOn(h.checkpoints, "probe");
    h.sent.length = 0;

    await h.watcher.tick();
    expect(probe).not.toHaveBeenCalled();

    h.moveMain("README.md", "b\n");
    await h.watcher.tick();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(1);
  });

  it("drops the warning when the task is no longer waiting", async () => {
    const h = await watch();
    const task = await h.task({ "README.md": "a\n" });
    h.moveMain("README.md", "b\n");
    await h.watcher.tick();
    h.sent.length = 0;
    h.repo.updateTaskStatus(task.id, "failed");

    await h.watcher.tick();

    expect(h.watcher.statuses()).toEqual({});
    expect(h.sent).toEqual([{ kind: "rebase.status", taskId: task.id, status: null }]);
  });

  it("skips tasks in the merge queue", async () => {
    const h = await watch();
    const task = await h.task({ "README.md": "a\n" });
    h.repo.setMergeQueuedAt(task.id, new Date().toISOString());

    await h.watcher.tick();

    expect(h.watcher.statuses()).toEqual({});
  });

  it("keeps checking the others after one fails", async () => {
    const h = await watch();
    const broken = await h.task({ "a.txt": "a\n" });
    const fine = await h.task({ "b.txt": "b\n" });
    fs.rmSync(path.join(broken.worktreePath!, ".git"));
    h.moveMain("other.txt", "x\n");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await h.watcher.tick();
    await h.watcher.tick();

    expect(h.watcher.statuses()[fine.id]).toMatchObject({ status: "behind_clean" });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("brings a clean task up to date", async () => {
    const h = await watch();
    const task = await h.task({ "work.txt": "work\n" });
    h.moveMain("other.txt", "x\n");
    await h.watcher.tick();

    expect((await h.watcher.updateFromMain(task.id)).result).toBe("updated");

    expect(h.repo.getTask(task.id)!.status).toBe("ready_to_merge");
    expect(fs.existsSync(path.join(task.worktreePath!, "other.txt"))).toBe(true);
    await h.watcher.tick();
    expect(h.watcher.statuses()[task.id]).toMatchObject({ status: "up_to_date" });
  });

  it("hands a conflicting update to the approval flow", async () => {
    const h = await watch();
    const task = await h.task({ "README.md": "a\n" });
    h.moveMain("README.md", "b\n");
    await h.watcher.tick();

    expect((await h.watcher.updateFromMain(task.id)).result).toBe("conflict");

    expect(h.repo.getTask(task.id)!.status).toBe("needs_approval");
    expect(h.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "merge_conflict", title: "Update failed", payload: { conflict: true } }]);
    expect(git(task.worktreePath!, "status", "--porcelain")).toBe("");
    expect(h.watcher.statuses()).toEqual({});
  });

  it("does not warn again about a conflict that the agent has resolved", async () => {
    const h = await watch();
    const task = await h.task({ "README.md": "a\n" });
    git(task.worktreePath!, "commit", "-qam", "work");
    h.moveMain("README.md", "b\n");
    // As the approval flow leaves it: merge started, files resolved, not yet committed.
    await h.worktreeManager.startConflictMerge(task.worktreePath!, "main");
    fs.writeFileSync(path.join(task.worktreePath!, "README.md"), "a and b\n");

    await h.watcher.tick();

    expect(h.watcher.statuses()[task.id]).toMatchObject({ status: "up_to_date" });
  });

  it("does not get in the way of the user while it checks", async () => {
    const h = await watch();
    const task = await h.task({ "work.txt": "work\n" });
    h.moveMain("other.txt", "x\n");
    let release!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    const real = h.checkpoints.probe.bind(h.checkpoints);
    const probe = vi.spyOn(h.checkpoints, "probe").mockImplementation(async (...args) => { await open; return real(...args); });
    const checking = h.watcher.tick();
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());

    expect(h.orchestrator.isActive).toBe(false);
    expect(h.orchestrator.isBusy(task.id)).toBe(false);
    let ran = false;
    const action = h.orchestrator.runExclusive(task.id, async () => { ran = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // It waits, so the folder is never removed or changed under a check.
    expect(ran).toBe(false);
    release();
    await Promise.all([checking, action]);
    expect(ran).toBe(true);
  });

  it("serves the statuses and the update over HTTP", async () => {
    const h = await watch();
    const task = await h.task({ "work.txt": "work\n" });
    h.moveMain("other.txt", "x\n");
    await h.watcher.tick();
    const token = "c".repeat(64);
    const { app } = createDaemonApp({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktreeManager,
      token, dataDir: h.dataDir, rebaseWatcher: h.watcher });
    const api = (url: string, method = "GET") => app.request(`http://127.0.0.1:4000${url}`,
      { method, headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` } });

    expect(await (await api("/api/rebase-status")).json()).toMatchObject({ items: { [task.id]: { status: "behind_clean" } } });
    expect((await api("/api/tasks/task_nope/update-from-main", "POST")).status).toBe(404);
    const updated = await api(`/api/tasks/${task.id}/update-from-main`, "POST");
    expect(await updated.json()).toMatchObject({ result: "updated", task: { id: task.id } });
    h.repo.updateTaskStatus(task.id, "failed");
    expect((await api(`/api/tasks/${task.id}/update-from-main`, "POST")).status).toBe(409);
  });
});
