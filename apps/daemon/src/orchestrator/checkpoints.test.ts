import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@acp/shared";
import { cleanup, git } from "./merge-queue.test.setup.js";
import { privateFile, refs, run, setupWithCheckpoints as setup, tree, waits, writes, type Harness } from "./checkpoints.test.setup.js";

afterEach(cleanup);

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
