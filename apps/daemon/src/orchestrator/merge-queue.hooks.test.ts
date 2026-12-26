import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, git, setup, setupConflict } from "./merge-queue.test.setup.js";

afterEach(cleanup);

describe("MergeQueue: hooks and conflicts", { timeout: 60_000 }, () => {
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

  it("reports a landing that hangs in the user's hook as a task event", async () => {
    const { repo, root, task, land } = await setup({ landWarningMs: 200 });
    fs.writeFileSync(path.join(root, ".git", "hooks", "post-merge"), "#!/bin/sh\nsleep 0.6\n", { mode: 0o755 });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")!.payload.summary).toMatch(/post-merge/);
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
});
