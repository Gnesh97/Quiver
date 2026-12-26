import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain, hook } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("WorktreeManager landing", () => {
  it("warns about a landing that hangs in the user's hook, without killing it", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    hook(repo, "post-merge", "sleep 0.6; touch hook-finished");
    const warnings: string[] = [];
    await new WorktreeManager(undefined, 200).land(repo, "main", "refs/heads/acp/task_m", (message) => warnings.push(message));
    expect(warnings).toEqual([expect.stringMatching(/Landing on main.*post-merge/s)]);
    expect(fs.existsSync(path.join(repo, "hook-finished"))).toBe(true);
  });

  it("carries a hook's output in the error", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    hook(repo, "pre-commit", "echo LINT-7; exit 1");
    await expect(manager.commitAll(wt, "task", () => false)).rejects.toThrow(/LINT-7/);
  });

  it("detects commits that main does not contain, on HEAD or on the task branch", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    expect(await manager.hasUnlandedCommits(wt, "main", branch)).toBe(false);
    git(wt, "commit", "--allow-empty", "-m", "late");
    expect(await manager.hasUnlandedCommits(wt, "main", branch)).toBe(true);
    git(wt, "checkout", "--detach", "main");
    expect(await manager.hasUnlandedCommits(wt, "main", branch)).toBe(true);
    await manager.land(repo, "main", branch);
    expect(await manager.hasUnlandedCommits(wt, "main", branch)).toBe(false);
  });

  it("diffs against the branch, not a tag of the same name", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    git(wt, "tag", "main", "HEAD");
    expect(await manager.getDiff(wt, "main")).toContain("a.txt");
  });

  it("moves main although the user configured squash merges", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    git(repo, "config", "branch.main.mergeOptions", "--squash");
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    await manager.land(repo, "main", branch);
    expect(head(repo, "refs/heads/main")).toBe(head(wt));
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("fails when main does not end up at the landed commit", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    hook(repo, "post-merge", "git update-ref refs/heads/main HEAD~1");
    await expect(manager.land(repo, "main", branch)).rejects.toThrow(/did not move/);
  });

  it("lands on a checked-out main and updates its files", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    write(repo, "untracked.txt", "mine\n");
    await manager.land(repo, "main", branch);
    expect(head(repo, "refs/heads/main")).toBe(head(wt));
    expect([read(repo, "a.txt"), read(repo, "untracked.txt")]).toEqual(["x\n", "mine\n"]);
  });

  it("lands on main while the root is on another branch, leaving its files alone", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    git(repo, "checkout", "-b", "other");
    await manager.land(repo, "main", branch);
    expect(head(repo, "refs/heads/main")).toBe(head(wt));
    expect(fs.existsSync(path.join(repo, "a.txt"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("refuses to land when main is checked out in another worktree or has moved", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    git(repo, "checkout", "-b", "other");
    const second = `${repo}-main`;
    tmpDirs.push(second);
    git(repo, "worktree", "add", second, "main");
    const main = head(repo, "main");
    await expect(manager.land(repo, "main", branch)).rejects.toThrow(/checked out/);
    expect(head(repo, "main")).toBe(main);
    commitMain(second, "b.txt", "b\n");
    await expect(manager.land(repo, "main", branch)).rejects.toMatchObject({ code: "MAIN_MOVED" });
  });

  it("keeps the user's uncommitted edit when landing would overwrite it", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    // With autostash git would move the edit away and back instead of refusing.
    git(repo, "config", "merge.autoStash", "true");
    write(wt, "README.md", "task\n"); await manager.commitAll(wt, "task", () => false);
    write(repo, "README.md", "mine\n");
    await expect(manager.land(repo, "main", branch)).rejects.toThrow();
    expect(read(repo, "README.md")).toBe("mine\n");
  });

  it("keeps the user's ignored file when landing would overwrite it", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(repo, ".git/info/exclude", "local.json\n");
    write(repo, "local.json", "mine\n");
    write(wt, "local.json", "task\n"); git(wt, "add", "-f", "local.json");
    await manager.commitAll(wt, "task", () => false);
    await expect(manager.land(repo, "main", branch)).rejects.toThrow();
    expect(read(repo, "local.json")).toBe("mine\n");
  });
});
