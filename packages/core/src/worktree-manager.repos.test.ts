import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tmpDirs, initTempRepo, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("WorktreeManager repos and crash restarts", () => {
  it("reports submodules and ignored repositories only while they hold work of their own", async () => {
    const { repo, wt } = await repoWithWorktree();
    const origin = initTempRepo();
    git(wt, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    git(wt, "commit", "-m", "submodule");
    write(repo, ".git/info/exclude", "ignored/\n");
    execFileSync("git", ["clone", "-q", origin, path.join(wt, "ignored", "deep", "clone")], { stdio: "pipe" });
    const list = async (skip: (rel: string) => boolean = () => false) =>
      manager.listReposWithOwnWork(wt, await manager.listIgnored(wt), skip);
    expect(await list()).toEqual({ submodules: [], ignored: [] });

    write(wt, "sub/README.md", "edit\n");
    const clone = path.join(wt, "ignored", "deep", "clone");
    git(clone, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    expect(await list()).toEqual({ submodules: ["sub"], ignored: ["ignored/deep/clone"] });
    expect(await list((rel) => rel.startsWith("ignored"))).toEqual({ submodules: ["sub"], ignored: [] });
  });

  it("does not take a clone checked out at a tag for work of its own", async () => {
    const { repo, wt } = await repoWithWorktree();
    const origin = initTempRepo();
    git(origin, "checkout", "--detach"); git(origin, "commit", "--allow-empty", "-m", "release"); git(origin, "tag", "v1");
    git(origin, "checkout", "main");
    write(repo, ".git/info/exclude", "ignored/\n");
    const clone = path.join(wt, "ignored", "clone");
    execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
    git(clone, "checkout", "-q", "v1");
    const list = async () => (await manager.listReposWithOwnWork(wt, await manager.listIgnored(wt), () => false)).ignored;
    expect(await list()).toEqual([]);
    git(clone, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    expect(await list()).toEqual(["ignored/clone"]);
    // The worker's own tag does not make the commit exist anywhere else.
    git(clone, "tag", "mine");
    expect(await list()).toEqual(["ignored/clone"]);
    git(clone, "checkout", "-q", "v1");
    git(clone, "checkout", "-q", "mine");
    expect(await list()).toEqual(["ignored/clone"]);
  });

  it("does not trust tags in a clone without a history of its HEAD", async () => {
    const { repo, wt } = await repoWithWorktree();
    const origin = initTempRepo();
    write(repo, ".git/info/exclude", "ignored/\n");
    const clone = path.join(wt, "ignored", "clone");
    execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
    git(clone, "config", "core.logAllRefUpdates", "false");
    git(clone, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    git(clone, "tag", "mine");
    fs.rmSync(path.join(clone, ".git", "logs"), { recursive: true });
    expect((await manager.listReposWithOwnWork(wt, await manager.listIgnored(wt), () => false)).ignored).toEqual(["ignored/clone"]);
  });

  it("marks a link even if main has the same object id there as an ordinary file", async () => {
    const { repo, wt } = await repoWithWorktree();
    const id = head(repo);
    git(repo, "update-index", "--add", "--cacheinfo", `100644,${id},sub`); git(repo, "commit", "-m", "file");
    git(wt, "update-index", "--add", "--cacheinfo", `160000,${id},sub`); git(wt, "commit", "-m", "link");
    expect((await manager.listChangedFiles(wt, "main")).gitlinks).toEqual(["sub"]);
  });

  it("uses the main branch, not a tag of the same name, for a workspace and its worktrees", async () => {
    const repo = initTempRepo();
    git(repo, "tag", "main");
    git(repo, "commit", "--allow-empty", "-m", "newer");
    expect(await manager.detectDefaultBranch(repo)).toBe("main");
    tmpDirs.push(`${repo}-wt`);
    const { worktreePath } = await manager.createWorktree({ repoPath: repo, baseBranch: "main", taskId: "t", worktreeRoot: `${repo}-wt` });
    expect(head(worktreePath)).toBe(head(repo, "refs/heads/main"));
  });

  describe("a start after a crash", () => {
    const again = (repo: string, wt: string) =>
      manager.createWorktree({ repoPath: repo, baseBranch: "main", taskId: "task_m", worktreeRoot: path.dirname(wt) });

    it.each(["left over", "deleted by hand"])("replaces a worktree that was %s", async (state) => {
      const { repo, wt, branch } = await repoWithWorktree();
      if (state === "deleted by hand") {
        fs.rmSync(wt, { recursive: true });
        await manager.pruneWorktrees(repo);
      }
      commitMain(repo, "new.txt", "n\n");
      expect(await again(repo, wt)).toEqual({ worktreePath: wt, branchName: branch });
      expect(fs.existsSync(path.join(wt, "new.txt"))).toBe(true);
    });

    it("never deletes a branch with commits of its own", async () => {
      const { repo, wt, branch } = await repoWithWorktree();
      git(wt, "commit", "--allow-empty", "-m", "work");
      const work = head(wt);
      await expect(again(repo, wt)).rejects.toMatchObject({ code: "UNLANDED" });
      expect(fs.existsSync(wt)).toBe(true);
      await expect(manager.removeWorktree(repo, wt, branch)).rejects.toMatchObject({ code: "UNLANDED" });
      fs.rmSync(wt, { recursive: true });
      await expect(again(repo, wt)).rejects.toMatchObject({ code: "UNLANDED" });
      expect(head(repo, branch)).toBe(work);
    });

    it("does not delete uncommitted edits", async () => {
      const { repo, wt } = await repoWithWorktree();
      write(wt, "README.md", "edit\n");
      await expect(again(repo, wt)).rejects.toThrow();
      expect(read(wt, "README.md")).toBe("edit\n");
    });
  });
});
