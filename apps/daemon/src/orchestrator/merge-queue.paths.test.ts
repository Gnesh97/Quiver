import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MergeQueue } from "./merge-queue.js";
import { cleanup, git, setup } from "./merge-queue.test.setup.js";

afterEach(cleanup);

describe("MergeQueue: what never lands", { timeout: 60_000 }, () => {
  it("rejects denied and bootstrapped paths the worker committed itself", async () => {
    const { repo, task, mainHead, land } = await setup({ bootstrap: { copy: ["local"] } });
    const before = mainHead();
    const a = await task({ ".env": "S=1\n", "a.txt": "a\n" });
    fs.mkdirSync(path.join(a.worktreePath!, "local"));
    fs.writeFileSync(path.join(a.worktreePath!, "local", "x.json"), "{}");
    git(a.worktreePath!, "add", "-f", ".");
    git(a.worktreePath!, "commit", "-m", "worker");
    await land(a);
    expect(mainHead()).toBe(before);
    const { detail } = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(detail).toContain(".env");
    expect(detail).toContain("local/x.json");
  });

  it("rejects a denied path that only exists in the branch's history", async () => {
    const { repo, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ ".env": "S=1\n", "a.txt": "a\n" });
    git(a.worktreePath!, "add", "-f", ".");
    git(a.worktreePath!, "commit", "-m", "worker");
    git(a.worktreePath!, "rm", ".env");
    git(a.worktreePath!, "commit", "-m", "oops");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: a.id })[0]!.detail).toContain(".env");
  });

  it("completes a task that lands a broken .acp.yaml and still handles the next one", async () => {
    const { repo, queue, workspace, task } = await setup();
    const a = await task({ ".acp.yaml": "version: 99\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(repo.getTask(b.id)!.status).toBe("needs_approval");
  });

  it.each(["secrets", "secrets/", "./secrets", "/secrets"])("neither commits nor lands anything below a denied directory (%s)", async (denied) => {
    const { repo, orchestrator, task, mainFiles, mainHead, land } = await setup({ denyPaths: [denied] });
    const start = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const secret = path.join(a.worktreePath!, "secrets", "deep", "k.txt");
    fs.mkdirSync(path.dirname(secret), { recursive: true });
    fs.writeFileSync(secret, "S");
    await land(a);
    // Landing would delete it with the worktree, so the user decides first.
    expect(mainHead()).toBe(start);
    expect(fs.readFileSync(secret, "utf8")).toBe("S");
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item).toMatchObject({ detail: expect.stringContaining("secrets/deep/k.txt"), payload: { retry: true } });
    fs.rmSync(secret);
    await orchestrator.resolveInboxItem(item.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("a.txt");
    expect(mainFiles()).not.toContain("secrets/deep/k.txt");
  });

  it("rejects a committed file below a denied .env directory", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    const before = mainHead();
    const b = await task({ "b.txt": "b\n" });
    fs.mkdirSync(path.join(b.worktreePath!, ".env"));
    fs.writeFileSync(path.join(b.worktreePath!, ".env", "k"), "S");
    git(b.worktreePath!, "add", "-f", ".");
    git(b.worktreePath!, "commit", "-m", "worker");
    await land(b);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: b.id })[0]!.detail).toContain(".env/k");
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it.each([false, true])("keeps a nested repository and reports it (committed by the worker: %s)", async (committed) => {
    const { repo, root, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const nested = path.join(a.worktreePath!, "nested");
    git(root, "clone", "-q", root, nested);
    if (committed) {
      git(a.worktreePath!, "add", ".");
      git(a.worktreePath!, "commit", "-m", "worker");
    }
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.existsSync(path.join(nested, "README.md"))).toBe(true);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ kind: "merge_conflict", detail: expect.stringContaining("nested") });
  });
});
