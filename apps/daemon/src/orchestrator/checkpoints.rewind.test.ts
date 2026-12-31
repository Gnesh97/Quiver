import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { cleanup, git } from "./merge-queue.test.setup.js";
import { privateFile, refs, run, setupWithCheckpoints as setup, source, type Harness } from "./checkpoints.test.setup.js";

afterEach(cleanup);

const TOKEN = "c".repeat(64);
const headers = { Host: "127.0.0.1:4000", Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const api = (h: Harness, url: string, body?: unknown) =>
  createDaemonApp({ repo: h.repo, orchestrator: h.orchestrator, worktreeManager: h.worktreeManager, token: TOKEN,
    dataDir: h.dataDir, checkpoints: h.checkpoints })
    .app.request(`http://127.0.0.1:4000${url}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
const rewind = (h: Harness, checkpointId: string, prompt = "try again") => api(h, `/api/checkpoints/${checkpointId}/rewind`, { prompt });

/** Each run appends a line to work.txt and, first, records what it found there into <dir>/seen.txt. */
const appends = (dir: string) => source([
  'console.log("writing");',
  `fs.writeFileSync(${JSON.stringify(path.join(dir, "seen.txt"))}, fs.existsSync("work.txt") ? fs.readFileSync("work.txt") : "");`,
  'fs.appendFileSync("work.txt", "line\\n");'
]);

/** A task with two runs: one line in work.txt after the first, two after the second. */
async function twoRuns(h: Harness): Promise<Task> {
  const task = await run(h);
  const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "work.txt", startLine: 1, endLine: 1, body: "more" });
  await h.orchestrator.runDiffCommentFix(task.id, comment.id);
  await vi.waitFor(() => expect(h.store.listByTask(task.id)).toHaveLength(2), { timeout: 20_000 });
  await h.waitForStatus(task, "ready_to_merge");
  return h.repo.getTask(task.id)!;
}

async function rewound(h: Harness, checkpointId: string): Promise<Task> {
  const res = await rewind(h, checkpointId);
  expect(res.status).toBe(201);
  const { task } = (await res.json()) as { task: Task };
  await h.waitForStatus(task, "ready_to_merge");
  return h.repo.getTask(task.id)!;
}

describe("starting again from a restore point", () => {
  it("starts the new task from exactly the chosen snapshot", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await twoRuns(h);
    const [first] = h.store.listByTask(sourceTask.id);

    const task = await rewound(h, first!.id);

    expect(fs.readFileSync(path.join(h.dir, "seen.txt"), "utf8")).toBe("line\n");
    expect(task).toMatchObject({ parentCheckpointId: first!.id, profile: sourceTask.profile, chatSessionId: null });
    expect(git(h.root, "log", `main..${task.branchName}`, "--format=%s")).not.toContain("checkpoint");
    expect(h.store.listByTask(task.id)[0]!.parentId).toBe(first!.id);
  });

  it("keeps the new task in the chat of the source task", async () => {
    const h = await setup({ agent: appends });
    const chat = h.repo.createChatSession({ workspaceId: h.workspace.id });
    const { task: sourceTask } = await h.orchestrator.startTask(h.workspace, "do it", { chatSessionId: chat.id });
    await h.waitForStatus(sourceTask, "ready_to_merge");

    const task = await rewound(h, h.store.listByTask(sourceTask.id)[0]!.id);

    expect(task.chatSessionId).toBe(chat.id);
  });

  it("leaves the source task as it was", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await run(h);
    const state = () => ({
      task: h.repo.getTask(sourceTask.id),
      head: git(sourceTask.worktreePath!, "rev-parse", "HEAD"),
      status: git(sourceTask.worktreePath!, "status", "--porcelain"),
      refs: refs(h, sourceTask.id)
    });
    const before = state();

    await rewound(h, h.store.listByTask(sourceTask.id)[0]!.id);

    expect(state()).toEqual(before);
  });

  it("inherits the merged source task's base after the workspace switches branches", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await run(h);
    await h.land(sourceTask);
    expect(h.repo.getTask(sourceTask.id)!.worktreePath).toBeNull();

    git(h.root, "branch", "dev");
    h.repo.setWorkspaceMainBranch(h.workspace.id, "dev");
    const task = await rewound(h, h.store.listByTask(sourceTask.id)[0]!.id);
    expect(task.baseBranch).toBe("main");
  });

  it("does not bring .env into the new folder", async () => {
    const h = await setup({ agent: appends });
    privateFile(h, ".env", "TOKEN=secret\n");
    const sourceTask = await run(h);

    const task = await rewound(h, h.store.listByTask(sourceTask.id)[0]!.id);

    expect(fs.existsSync(path.join(task.worktreePath!, ".env"))).toBe(false);
  });

  it("refuses a restore point whose commit is gone", async () => {
    const h = await setup();
    const sourceTask = await h.task({ "work.txt": "x" });
    const checkpoint = h.store.insert({ taskId: sourceTask.id, runId: null, parentId: null, commitSha: "0".repeat(40),
      treeSha: "0".repeat(40), eventId: null, logOffset: null, label: "gone" });

    const res = await rewind(h, checkpoint.id);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This restore point is no longer available." });
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("refuses while the source task runs", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await run(h);
    h.repo.updateTaskStatus(sourceTask.id, "running");

    expect((await rewind(h, h.store.listByTask(sourceTask.id)[0]!.id)).status).toBe(409);
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("refuses a dirty repository without creating a task", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await run(h);
    fs.writeFileSync(path.join(h.root, "README.md"), "edited\n");

    expect((await rewind(h, h.store.listByTask(sourceTask.id)[0]!.id)).status).toBe(409);
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("answers 404 for an unknown restore point and 400 without instructions", async () => {
    const h = await setup({ agent: appends });
    expect((await rewind(h, "ckp_nope")).status).toBe(404);
    expect((await rewind(h, "ckp_nope", " ")).status).toBe(400);
  });

  it("lists a task's restore points oldest first", async () => {
    const h = await setup({ agent: appends });
    const sourceTask = await twoRuns(h);

    const res = await api(h, `/api/tasks/${sourceTask.id}`);

    expect(((await res.json()) as { checkpoints: { label: string }[] }).checkpoints.map((c) => c.label))
      .toEqual(["After run 1", "After run 2"]);
  });
});
