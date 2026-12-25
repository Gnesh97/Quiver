import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { createDaemonApp } from "../server/app.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";

afterEach(cleanup);

type Harness = Awaited<ReturnType<typeof setup>>;

const source = (lines: string[]) => ['const fs = require("fs");', ...lines].join("\n");
const writes = (files: Record<string, string>) => () =>
  source(["console.log(\"writing\");", ...Object.entries(files).map(([rel, text]) =>
    `fs.mkdirSync(require("path").dirname(${JSON.stringify(rel)}), { recursive: true }); fs.writeFileSync(${JSON.stringify(rel)}, ${JSON.stringify(text)});`)]);
/** Writes work.txt, then runs until <dir>/gate exists. */
const waits = (dir: string) => source([
  'fs.writeFileSync("work.txt", "work\\n");',
  `setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(dir, "gate"))})) process.exit(0); }, 20);`
]);

async function run(h: Harness): Promise<Task> {
  const { task } = await h.orchestrator.startTask(h.workspace, "do it");
  await h.waitForStatus(task, "ready_to_merge");
  return h.repo.getTask(task.id)!;
}

const tree = (h: Harness, commit: string) => git(h.root, "ls-tree", "-r", "--name-only", commit).trim().split("\n");
/** Ignored in the user's checkout, so that it does not make the repository dirty. */
const privateFile = (h: Harness, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(h.root, rel)), { recursive: true });
  fs.writeFileSync(path.join(h.root, rel), text);
  fs.appendFileSync(path.join(h.root, ".git", "info", "exclude"), `${rel.split("/")[0]}\n`);
};

describe("restore points", () => {
  it("saves a checkpoint when a run ends", async () => {
    const h = await setup({ agent: writes({ "work.txt": "work\n" }) });
    const task = await run(h);

    const [checkpoint, ...rest] = h.store.listByTask(task.id);
    expect(rest).toEqual([]);
    expect(git(h.root, "rev-parse", `refs/acp/checkpoints/${task.id}/${checkpoint!.id}`).trim()).toBe(checkpoint!.commitSha);
    expect(checkpoint).toMatchObject({ runId: h.repo.listTaskRuns(task.id)[0]!.id, parentId: null, label: "After run 1" });
    expect(checkpoint!.eventId).not.toBeNull();
    expect(checkpoint!.logOffset).not.toBeNull();
    expect(tree(h, checkpoint!.commitSha)).toContain("work.txt");
  });

  it("saves one when the user stops a run", async () => {
    const h = await setup({ agent: waits });
    const { task } = await h.orchestrator.startTask(h.workspace, "do it");
    const worktree = h.repo.getTask(task.id)!.worktreePath!;
    await vi.waitFor(() => expect(fs.existsSync(path.join(worktree, "work.txt"))).toBe(true), { timeout: 20_000 });

    await h.orchestrator.stopTask(task.id);

    expect(h.repo.getTask(task.id)!.status).toBe("failed");
    expect(h.store.listByTask(task.id)).toHaveLength(1);
  });

  it("links it to the previous one", async () => {
    const h = await setup({ agent: writes({ "work.txt": "work\n" }) });
    const task = await run(h);
    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "work.txt", startLine: 1, endLine: 1, body: "again" });

    await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    await vi.waitFor(() => expect(h.store.listByTask(task.id)).toHaveLength(2), { timeout: 20_000 });
    await h.waitForStatus(task, "ready_to_merge");

    const [first, second] = h.store.listByTask(task.id);
    expect(second!.parentId).toBe(first!.id);
    expect(second!.label).toBe("After run 2");
  });

  it("never stores files below a bootstrapped directory", async () => {
    const h = await setup({ agent: writes({ "local/c.txt": "new\n", "localx.txt": "x\n" }), bootstrap: { copy: ["local"] } });
    fs.mkdirSync(path.join(h.root, "local"));
    fs.writeFileSync(path.join(h.root, "local", "b.txt"), "private\n");
    // Only this file: what the agent adds beside it is kept out by the rule alone, not by git.
    fs.appendFileSync(path.join(h.root, ".git", "info", "exclude"), "local/b.txt\n");
    const task = await run(h);

    const files = tree(h, h.store.listByTask(task.id)[0]!.commitSha);
    expect(files).toContain("localx.txt");
    expect(files.filter((rel) => rel.startsWith("local/"))).toEqual([]);
  });

  it("applies deny paths added after the task started", async () => {
    const h = await setup({ agent: waits });
    const { task } = await h.orchestrator.startTask(h.workspace, "do it");
    const config = JSON.parse(fs.readFileSync(path.join(h.root, ".acp.yaml"), "utf8"));
    fs.writeFileSync(path.join(h.root, ".acp.yaml"), JSON.stringify({ ...config, env: { denyPaths: ["work.txt"] } }));
    fs.writeFileSync(path.join(h.dir, "gate"), "");
    await h.waitForStatus(task, "ready_to_merge");

    expect(tree(h, h.store.listByTask(task.id)[0]!.commitSha)).not.toContain("work.txt");
  });

  it("never stores a copy of a denied file under another name", async () => {
    const secret = "TOKEN=very-secret\n";
    const h = await setup({ agent: writes({ "notes.txt": secret, "copy/key.txt": "PRIVATE\n", "empty.txt": "" }), denyPaths: ["vault"] });
    privateFile(h, ".env", secret);
    privateFile(h, "vault/key.txt", "PRIVATE\n");
    const task = await run(h);

    const files = tree(h, h.store.listByTask(task.id)[0]!.commitSha);
    expect(files).not.toContain("notes.txt");
    expect(files).not.toContain("copy/key.txt");
    expect(files).toContain("empty.txt");
    for (const content of [secret, "PRIVATE\n"]) {
      const blob = execFileSync("git", ["hash-object", "--stdin"], { cwd: h.root, input: content, encoding: "utf8" }).trim();
      expect(() => git(h.root, "cat-file", "-e", blob)).toThrow();
    }
  });

  it("still settles the run when the snapshot fails", async () => {
    const h = await setup({ agent: writes({ "work.txt": "work\n" }), snapshotTimeoutMs: 1 });
    const task = await run(h);

    expect(h.store.listByTask(task.id)).toEqual([]);
    expect(h.repo.listEventsByTask(task.id).filter((event) => event.type === "task.warning").map((event) => event.payload.summary))
      .toEqual([expect.stringContaining("A restore point could not be saved for this run.")]);
  });
});

const refs = (h: Harness, taskId: string) =>
  git(h.root, "for-each-ref", "--format=%(refname)", `refs/acp/checkpoints/${taskId}`).split("\n").filter(Boolean);

describe("restore point cleanup", () => {
  const work = writes({ "work.txt": "work\n" });
  const capture = (h: Harness, task: Task) => h.checkpoints.capture({
    task, workspace: h.workspace, configs: [null], runId: null, eventId: null, logOffset: null, label: "manual"
  });

  it("keeps 50 per task and removes the refs of the others", async () => {
    const h = await setup();
    const task = await h.task({ "work.txt": "x" });
    const other = await h.task({ "work.txt": "y" });
    await capture(h, other);
    const oldest = await capture(h, task);
    const head = git(h.root, "rev-parse", "main").trim();
    for (let i = 0; i < 48; i++) {
      h.store.insert({ taskId: task.id, runId: null, parentId: null, commitSha: head, treeSha: head,
        eventId: null, logOffset: null, label: `old ${i}` });
    }
    await capture(h, task);
    expect(h.store.countByTask(task.id)).toBe(50);
    expect(refs(h, task.id)).toContain(`refs/acp/checkpoints/${task.id}/${oldest.id}`);

    await capture(h, task);

    expect(h.store.countByTask(task.id)).toBe(50);
    expect(refs(h, task.id)).not.toContain(`refs/acp/checkpoints/${task.id}/${oldest.id}`);
    expect(refs(h, other.id)).toHaveLength(1);
  });

  it("deletes restore points with the task's changes", async () => {
    const h = await setup({ agent: work });
    const task = await run(h);
    expect(refs(h, task.id)).toHaveLength(1);

    await h.orchestrator.discardTask(task.id);

    expect(h.store.listByTask(task.id)).toEqual([]);
    expect(refs(h, task.id)).toEqual([]);
  });

  it("keeps them when a merged task's folder is cleaned up", async () => {
    const h = await setup({ agent: work });
    const task = await run(h);
    h.repo.updateTaskStatus(task.id, "done");

    await h.orchestrator.discardTask(task.id);

    expect(h.store.listByTask(task.id)).toHaveLength(1);
    expect(refs(h, task.id)).toHaveLength(1);
  });

  it("keeps them after a merge", async () => {
    const h = await setup({ agent: work });
    const task = await run(h);

    await h.land(task);

    expect(h.repo.getTask(task.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(h.store.listByTask(task.id)).toHaveLength(1);
    expect(refs(h, task.id)).toHaveLength(1);
  });
});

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
    const source = await twoRuns(h);
    const [first] = h.store.listByTask(source.id);

    const task = await rewound(h, first!.id);

    expect(fs.readFileSync(path.join(h.dir, "seen.txt"), "utf8")).toBe("line\n");
    expect(task).toMatchObject({ parentCheckpointId: first!.id, profile: source.profile, chatSessionId: null });
    expect(git(h.root, "log", `main..${task.branchName}`, "--format=%s")).not.toContain("checkpoint");
    expect(h.store.listByTask(task.id)[0]!.parentId).toBe(first!.id);
  });

  it("keeps the new task in the chat of the source task", async () => {
    const h = await setup({ agent: appends });
    const chat = h.repo.createChatSession({ workspaceId: h.workspace.id });
    const { task: source } = await h.orchestrator.startTask(h.workspace, "do it", { chatSessionId: chat.id });
    await h.waitForStatus(source, "ready_to_merge");

    const task = await rewound(h, h.store.listByTask(source.id)[0]!.id);

    expect(task.chatSessionId).toBe(chat.id);
  });

  it("leaves the source task as it was", async () => {
    const h = await setup({ agent: appends });
    const source = await run(h);
    const state = () => ({
      task: h.repo.getTask(source.id),
      head: git(source.worktreePath!, "rev-parse", "HEAD"),
      status: git(source.worktreePath!, "status", "--porcelain"),
      refs: refs(h, source.id)
    });
    const before = state();

    await rewound(h, h.store.listByTask(source.id)[0]!.id);

    expect(state()).toEqual(before);
  });

  it("works after the source task was merged", async () => {
    const h = await setup({ agent: appends });
    const source = await run(h);
    await h.land(source);
    expect(h.repo.getTask(source.id)!.worktreePath).toBeNull();

    await rewound(h, h.store.listByTask(source.id)[0]!.id);
  });

  it("does not bring .env into the new folder", async () => {
    const h = await setup({ agent: appends });
    privateFile(h, ".env", "TOKEN=secret\n");
    const source = await run(h);

    const task = await rewound(h, h.store.listByTask(source.id)[0]!.id);

    expect(fs.existsSync(path.join(task.worktreePath!, ".env"))).toBe(false);
  });

  it("refuses a restore point whose commit is gone", async () => {
    const h = await setup();
    const source = await h.task({ "work.txt": "x" });
    const checkpoint = h.store.insert({ taskId: source.id, runId: null, parentId: null, commitSha: "0".repeat(40),
      treeSha: "0".repeat(40), eventId: null, logOffset: null, label: "gone" });

    const res = await rewind(h, checkpoint.id);

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This restore point is no longer available." });
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("refuses while the source task runs", async () => {
    const h = await setup({ agent: appends });
    const source = await run(h);
    h.repo.updateTaskStatus(source.id, "running");

    expect((await rewind(h, h.store.listByTask(source.id)[0]!.id)).status).toBe(409);
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("refuses a dirty repository without creating a task", async () => {
    const h = await setup({ agent: appends });
    const source = await run(h);
    fs.writeFileSync(path.join(h.root, "README.md"), "edited\n");

    expect((await rewind(h, h.store.listByTask(source.id)[0]!.id)).status).toBe(409);
    expect(h.repo.listTasks()).toHaveLength(1);
  });

  it("answers 404 for an unknown restore point and 400 without instructions", async () => {
    const h = await setup({ agent: appends });
    expect((await rewind(h, "ckp_nope")).status).toBe(404);
    expect((await rewind(h, "ckp_nope", " ")).status).toBe(400);
  });

  it("lists a task's restore points oldest first", async () => {
    const h = await setup({ agent: appends });
    const source = await twoRuns(h);

    const res = await api(h, `/api/tasks/${source.id}`);

    expect(((await res.json()) as { checkpoints: { label: string }[] }).checkpoints.map((c) => c.label))
      .toEqual(["After run 1", "After run 2"]);
  });
});

describe("a continued run", () => {
  it("still leaves out what was denied when the task started", async () => {
    const h = await setup({ agent: writes({ "work.txt": "work\n", "private.txt": "private\n" }), denyPaths: ["private.txt"] });
    const task = await run(h);
    const config = JSON.parse(fs.readFileSync(path.join(h.root, ".acp.yaml"), "utf8"));
    fs.writeFileSync(path.join(h.root, ".acp.yaml"), JSON.stringify({ ...config, env: { denyPaths: [] } }));
    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "work.txt", startLine: 1, endLine: 1, body: "again" });

    await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    await vi.waitFor(() => expect(h.store.listByTask(task.id)).toHaveLength(2), { timeout: 20_000 });
    await h.waitForStatus(task, "ready_to_merge");

    expect(tree(h, h.store.listByTask(task.id)[1]!.commitSha)).not.toContain("private.txt");
  });
});

describe("restore points of merged tasks", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const work = writes({ "work.txt": "work\n" });

  it("are deleted 14 days after the merge", async () => {
    const h = await setup({ agent: work });
    const task = await run(h);
    await h.land(task);

    await h.orchestrator.expireCheckpoints(Date.now() + 13 * DAY);
    expect(h.store.listByTask(task.id)).toHaveLength(1);
    expect(refs(h, task.id)).toHaveLength(1);

    await h.orchestrator.expireCheckpoints(Date.now() + 15 * DAY);
    expect(h.store.listByTask(task.id)).toEqual([]);
    expect(refs(h, task.id)).toEqual([]);
  });

  it("stay while the task is not merged", async () => {
    const h = await setup({ agent: work });
    const task = await run(h);

    await h.orchestrator.expireCheckpoints(Date.now() + 15 * DAY);

    expect(h.store.listByTask(task.id)).toHaveLength(1);
    expect(refs(h, task.id)).toHaveLength(1);
  });
});
