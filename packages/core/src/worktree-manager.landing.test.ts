import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, initTempRepo, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain, hook } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("WorktreeManager branches and landing", () => {
  it("lists links the worker created once, by the link itself", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(repo, ".git/info/exclude", "ignored\n");
    const target = path.join(repo, "..", `${path.basename(repo)}-target`);
    fs.mkdirSync(path.join(target, "deep"), { recursive: true });
    tmpDirs.push(target);
    for (const name of ["one.txt", "two.txt", "deep/three.txt"]) fs.writeFileSync(path.join(target, name), "x\n");
    fs.symlinkSync(target, path.join(wt, "linked"), "junction");
    fs.symlinkSync(target, path.join(wt, "ignored"), "junction");
    write(wt, "a.txt", "x\n");
    expect(await manager.listUntrackedLinks(wt)).toEqual(["linked"]);
    expect(await manager.listUncommitted(wt)).toEqual(["a.txt"]);
  });

  it("repairs a branch name stored as heads/<name>, but not a branch that is called so", async () => {
    const { repo } = await repoWithWorktree();
    expect(await manager.repairBranchName(repo, "heads/main")).toBe("main");
    expect(await manager.repairBranchName(repo, "main")).toBe("main");
    expect(await manager.repairBranchName(repo, "heads/gone")).toBe("heads/gone");
    git(repo, "branch", "heads/main");
    expect(await manager.repairBranchName(repo, "heads/main")).toBe("heads/main");
  });

  it.each(["abortUnresolvedMerge", "commitAll"] as const)("does not conclude mergeBase's own binary conflict after a crash (%s)", async (next) => {
    const { repo, wt } = await repoWithWorktree();
    fs.writeFileSync(path.join(wt, "b.bin"), Buffer.from([0, 1]));
    await manager.commitAll(wt, "task", () => false);
    fs.writeFileSync(path.join(repo, "b.bin"), Buffer.from([0, 2]));
    git(repo, "add", "b.bin"); git(repo, "commit", "-m", "main");
    // As if the daemon died between the conflict and its undo.
    const crashing = new WorktreeManager();
    vi.spyOn(crashing as unknown as { undoMerge: () => Promise<void> }, "undoMerge").mockRejectedValue(new Error("crash"));
    await expect(crashing.mergeBase(wt, "main")).rejects.toThrow("crash");
    const before = head(wt);

    if (next === "commitAll") expect(await manager.commitAll(wt, "merge", () => false)).toBe(false);
    else await manager.abortUnresolvedMerge(wt);
    expect(head(wt)).toBe(before);
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: false, conflicts: ["b.bin"] });
  });

  it.each(["abortUnresolvedMerge", "commitAll"] as const)("keeps a conflict an agent resolved after mergeBase failed to undo it (%s)", async (next) => {
    for (const isStaged of [false, true]) {
      const { repo, wt } = await repoWithWorktree();
      write(wt, "README.md", "task\n");
      await manager.commitAll(wt, "task", () => false);
      commitMain(repo, "README.md", "main\n");
      const failing = new WorktreeManager();
      vi.spyOn(failing as unknown as { undoMerge: () => Promise<void> }, "undoMerge").mockRejectedValue(new Error("crash"));
      await expect(failing.mergeBase(wt, "main")).rejects.toThrow("crash");
      // Staged: the agent took over without a new merge, so the marker file is still there.
      if (!isStaged) await manager.startConflictMerge(wt, "main");
      write(wt, "README.md", "resolved\n");
      if (isStaged) git(wt, "add", "README.md");
      if (next === "abortUnresolvedMerge") await manager.abortUnresolvedMerge(wt);
      expect(await manager.commitAll(wt, "merge", () => false)).toBe(true);
      expect(read(wt, "README.md")).toBe("resolved\n");
      expect(head(wt, "HEAD^2")).toBe(head(repo, "main"));
    }
  });

  it("accepts marker lines a file always had, but not those a merge left", async () => {
    const { repo, wt } = await repoWithWorktree();
    const doc = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n";
    write(wt, "doc.md", `${doc}1\n2\n3\n4\n5\n`);
    expect(await manager.commitAll(wt, "doc", () => false)).toBe(true);
    await manager.land(repo, "main", "refs/heads/acp/task_m");
    // Both sides edit the file, so the merge result differs from each of them.
    write(wt, "doc.md", `${doc}one\n2\n3\n4\n5\n`); write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "doc.md", `${doc}1\n2\n3\n4\nfive\n`);
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: true });
    expect(await manager.findCommittedConflicts(wt, "main", ["doc.md", "README.md"])).toEqual([]);

    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    git(wt, "commit", "-am", "worker");
    expect(await manager.findCommittedConflicts(wt, "main", ["doc.md", "README.md"])).toEqual(["README.md"]);
  });

  it("finds a conflicted file that was committed after the merge itself was dropped", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    git(wt, "reset"); git(wt, "commit", "-am", "worker");
    expect(await manager.findCommittedConflicts(wt, "main", ["README.md"])).toEqual(["README.md"]);
  });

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

  it("warns about a landing that hangs in the user's hook, without killing it", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    hook(repo, "post-merge", "sleep 2; touch hook-finished");
    const warnings: string[] = [];
    await new WorktreeManager(undefined, 500).land(repo, "main", "refs/heads/acp/task_m", (message) => warnings.push(message));
    expect(warnings).toEqual([expect.stringMatching(/Landing on main.*post-merge/s)]);
    expect(fs.existsSync(path.join(repo, "hook-finished"))).toBe(true);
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

  it("carries a hook's output in the error", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n");
    hook(repo, "pre-commit", "echo LINT-7; exit 1");
    await expect(manager.commitAll(wt, "task", () => false)).rejects.toThrow(/LINT-7/);
  });

  it("aborts an interrupted merge only while conflict markers remain", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    write(wt, "README.md", "resolved\n");
    await manager.abortUnresolvedMerge(wt);
    expect(read(wt, "README.md")).toBe("resolved\n");
    expect(await manager.commitAll(wt, "merge", () => false)).toBe(true);
    expect(head(wt, "HEAD^2")).toBe(head(repo, "main"));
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
