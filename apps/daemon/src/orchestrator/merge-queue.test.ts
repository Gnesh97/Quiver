import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDaemonApp } from "../server/app.js";
import { MergeQueue } from "./merge-queue.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";

afterEach(cleanup);

describe("MergeQueue", { timeout: 60_000 }, () => {
  it("lands on the task's original base after the workspace switches branches", async () => {
    const { repo, root, workspace, task, land, mainFiles } = await setup();
    const started = await task({ "feature.txt": "feature\n" });
    git(root, "branch", "dev");
    const devHead = git(root, "rev-parse", "dev");
    repo.setWorkspaceMainBranch(workspace.id, "dev");

    await land(started);

    expect(repo.getTask(started.id)).toMatchObject({ status: "done", baseBranch: "main" });
    expect(mainFiles()).toContain("feature.txt");
    expect(git(root, "rev-parse", "dev")).toBe(devHead);
  });

  it("lands disjoint branches one after the other", async () => {
    const { repo, queue, workspace, task, mainFiles } = await setup();
    const a = await task({ "a.txt": "a\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect([a, b].map((t) => repo.getTask(t.id)!.status)).toEqual(["done", "done"]);
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
  });

  it("releases everything the landed task held, without following its links", async () => {
    const { repo, root, dataDir, settled, task, land } = await setup({
      bootstrap: { link: ["node_modules"] },
      verify: () => "require('fs').writeFileSync(process.env.ACP_TEST_DB, process.env.ACP_PORT)"
    });
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "node_modules", "dep.js"), "dep\n");
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "node_modules/\n");
    const a = await task({ "a.txt": "a\n" });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(a.worktreePath!, "node_modules"), "junction");
    await land(a);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null, branchName: null, portBase: null, mergeQueuedAt: null });
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "tmp", a.id))).toBe(false);
    expect(git(root, "branch", "--list", a.branchName!)).toBe("");
    expect(fs.readFileSync(path.join(root, "node_modules", "dep.js"), "utf8")).toBe("dep\n");
    expect(repo.listEventsByTask(a.id).map((e) => e.type)).toEqual(["merge.queued", "merge.completed"]);
    // onTaskSettled is what makes the DAG scheduler tick.
    expect(settled).toEqual([`${a.id}:done`]);
  });

  it("does not start a held task, and lands it once the hold is released", async () => {
    const { repo, queue, orchestrator, workspace, task } = await setup();
    const a = await task({ "a.txt": "a\n" });
    const b = await task({ "b.txt": "b\n" });
    const release = orchestrator.holdMerges([b.id]);
    queue.enqueue(a.id); queue.enqueue(b.id);
    await expect.poll(() => repo.getTask(a.id)!.status, { timeout: 30_000 }).toBe("done");
    expect(repo.getTask(b.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: expect.any(String) });
    release();
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(b.id)!.status).toBe("done");
  });

  it("returns a conflicting branch to the inbox and leaves main alone", async () => {
    const { repo, queue, workspace, task } = await setup();
    const a = await task({ "README.md": "a\n" });
    const b = await task({ "README.md": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(b.id)!.status).toBe("needs_approval");
    const item = repo.listInboxItems({ taskId: b.id })[0]!;
    expect(item.kind).toBe("merge_conflict");
    expect(item.payload).toEqual({ conflict: true });
    expect(item.detail).toContain("README.md");
    expect(fs.readFileSync(path.join(workspace.rootPath, "README.md"), "utf8")).toBe("a\n");
    expect(repo.getTask(b.id)!.mergeQueuedAt).toBeNull();
    expect(repo.listEventsByTask(b.id).map((e) => e.type)).toContain("merge.failed");
  });

  it("does not land a branch whose verify command fails, and goes on with the next one", async () => {
    const { repo, queue, workspace, task, mainFiles, mainHead } = await setup({
      verify: () => "if (require('fs').existsSync('bad.txt')) { console.log('BOOM-42'); process.exit(1); }"
    });
    const before = mainHead();
    const bad = await task({ "bad.txt": "x\n" });
    const good = await task({ "good.txt": "x\n" });
    queue.enqueue(bad.id);
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: bad.id })[0]).toMatchObject({ kind: "merge_conflict", detail: expect.stringContaining("BOOM-42") });
    expect(repo.listInboxItems({ taskId: bad.id })[0]!.payload).toEqual({});
    queue.enqueue(good.id);
    await queue.whenIdle(workspace.id);
    expect(mainFiles()).toContain("good.txt");
    expect(mainFiles()).not.toContain("bad.txt");
  });

  it.each([
    ["the commands are not approved", { approved: false }, /not approved.*"Allow project setup commands"/],
    ["there are no verify commands", { verify: null }, /no verify commands.*"Reload project settings"/i]
  ] as const)("refuses to queue a task when %s, and says how to fix it", async (_name, options, reason) => {
    const { repo, queue, workspace, task, mainHead } = await setup(options);
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    expect(queue.blocker(workspace.id)).toMatch(reason);
    expect(() => queue.enqueue(a.id)).toThrow(reason);
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.getTask(a.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect(repo.listInboxItems({ taskId: a.id })).toEqual([]);
  });

  it("does not loop through the inbox when the config stops being approved while a task is queued", async () => {
    const { repo, queue, workspace, orchestrator, root, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const original = fs.readFileSync(path.join(root, ".acp.yaml"), "utf8");
    queue.enqueue(a.id);
    // The queue has not started yet.
    fs.writeFileSync(path.join(root, ".acp.yaml"), JSON.stringify({ version: 1, verify: { test: [{ command: "other" }] } }));
    await queue.whenIdle(workspace.id);
    const [item] = repo.listInboxItems({ taskId: a.id });
    expect(item).toMatchObject({ kind: "merge_conflict", detail: expect.stringMatching(/changed.*"Reload project settings"/), payload: { retry: true } });
    await orchestrator.resolveInboxItem(item!.id, "approved");
    expect(() => queue.enqueue(a.id)).toThrow(/"Reload project settings"/);
    expect(repo.listInboxItems({ taskId: a.id })).toHaveLength(1);
    expect(mainHead()).toBe(before);

    fs.writeFileSync(path.join(root, ".acp.yaml"), original);
    expect(queue.blocker(workspace.id)).toBeNull();
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
  });

  it("reports the blocker with the task detail and refuses the enqueue route", async () => {
    const { repo, queue, orchestrator, worktreeManager, dataDir, task } = await setup({ approved: false });
    const a = await task({ "a.txt": "a\n" });
    const token = "c".repeat(64);
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token, dataDir, mergeQueue: queue });
    const send = async (method: string, url: string) => {
      const res = await app.request(`http://127.0.0.1:4000${url}`, { method, headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` } });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect((await send("GET", `/api/tasks/${a.id}`)).body.mergeBlocker).toMatch(/not approved/);
    expect(await send("POST", `/api/tasks/${a.id}/enqueue-merge`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/not approved/) } });
    repo.updateTaskStatus(a.id, "done");
    expect((await send("GET", `/api/tasks/${a.id}`)).body.mergeBlocker).toBeNull();
  });

  it("merges and tests again when main moves during verification", async () => {
    const { repo, task, mainFiles, land } = await setup({
      verify: (dir) => `const fs = require("fs"), cp = require("child_process"), dir = ${JSON.stringify(dir)};
        fs.appendFileSync(dir + "/runs.txt", "x"); fs.writeFileSync("leftover.txt", "");
        if (fs.readFileSync(dir + "/runs.txt", "utf8") !== "x") process.exit(fs.existsSync("user.txt") ? 0 : 1);
        fs.writeFileSync(dir + "/repo/user.txt", "u");
        cp.execFileSync("git", ["add", "user.txt"], { cwd: dir + "/repo" });
        cp.execFileSync("git", ["commit", "-m", "user"], { cwd: dir + "/repo" });`
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "user.txt"]));
    expect(mainFiles()).not.toContain("leftover.txt");
  });
});
