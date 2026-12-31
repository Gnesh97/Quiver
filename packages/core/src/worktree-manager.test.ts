import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DENY_PATHS } from "@acp/shared";
import { matchDenyPath } from "./worktree-bootstrap.js";
import { WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, initTempRepo, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

describe("readDiffFileContents", () => {
  it("reads modified, new, deleted and renamed files against main", async () => {
    const repo = initTempRepo();
    write(repo, "README.md", "updated\n");
    write(repo, "new.txt", "yeni\n");
    expect(await manager.readDiffFileContents(repo, "main", "README.md"))
      .toEqual({ oldContents: "initial\n", newContents: "updated\n" });
    expect(await manager.readDiffFileContents(repo, "main", "new.txt"))
      .toEqual({ oldContents: "", newContents: "yeni\n" });
    fs.unlinkSync(path.join(repo, "README.md"));
    expect(await manager.readDiffFileContents(repo, "main", "README.md"))
      .toEqual({ oldContents: "initial\n", newContents: "" });
    expect(await manager.readDiffFileContents(repo, "main", "new.txt", "README.md"))
      .toEqual({ oldContents: "initial\n", newContents: "yeni\n" });
  });

  it("rejects traversal on either side and directories", async () => {
    const repo = initTempRepo();
    for (const [file, oldFile] of [
      ["../outside"], ["README.md", "dir/../outside"], ["\0"], ["/absolute"], ["C:relative"], [".git"]
    ]) {
      await expect(manager.readDiffFileContents(repo, "main", file!, oldFile))
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("preserves exact Git filenames on both sides", async () => {
    const repo = initTempRepo();
    const names = process.platform === "win32" ? [" spaced.txt"] : [" spaced.txt", "a\\b.txt "];
    for (const name of names) {
      commitMain(repo, name, "before\n");
      write(repo, name, "after\n");
      expect(await manager.readDiffFileContents(repo, "main", name))
        .toEqual({ oldContents: "before\n", newContents: "after\n" });
    }
    if (process.platform === "win32") {
      await expect(manager.readDiffFileContents(repo, "main", "README.md", "..\\outside"))
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("reads the displayed merge base after main advances on the same file", async () => {
    const { repo, wt } = await repoWithWorktree();
    commitMain(repo, "README.md", "advanced\n");
    write(wt, "README.md", "task\n");
    expect(await manager.getDiff(wt, "main")).toContain("-initial\n+task\n");
    expect(await manager.readDiffFileContents(wt, "main", "README.md"))
      .toEqual({ oldContents: "initial\n", newContents: "task\n" });
  });

  it("checks resolved targets and previous paths before reading", async () => {
    const repo = initTempRepo();
    fs.symlinkSync(repo, path.join(repo, "alias"), "junction");
    const opts = { isProtected: (rel: string) => rel === "README.md" };
    for (const file of ["README.md", "alias/README.md"]) {
      await expect(manager.readDiffFileContents(repo, "main", file, undefined, opts))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(manager.readDiffFileContents(repo, "main", "new.txt", "README.md", opts))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it.each([
    { contents: Buffer.alloc(1_048_577, "x"), message: "File is too large to expand inline." },
    { contents: Buffer.from("a\0b"), message: "Binary file cannot be expanded inline." }
  ])("rejects unsafe contents on both sides with $message", async ({ contents, message }) => {
    const repo = initTempRepo();
    fs.writeFileSync(path.join(repo, "data"), contents);
    await expect(manager.readDiffFileContents(repo, "main", "data"))
      .rejects.toMatchObject({ code: "BAD_REQUEST", message });
    git(repo, "add", "data");
    git(repo, "commit", "-m", "data");
    write(repo, "data", "text");
    await expect(manager.readDiffFileContents(repo, "main", "data"))
      .rejects.toMatchObject({ code: "BAD_REQUEST", message });
  });

  it("accepts exactly 1 MiB with a NUL after the first 8192 bytes", async () => {
    const repo = initTempRepo();
    const contents = Buffer.alloc(1_048_576, "x");
    contents[8192] = 0;
    fs.writeFileSync(path.join(repo, "data"), contents);
    const result = await manager.readDiffFileContents(repo, "main", "data");
    expect(result.newContents).toBe(contents.toString("utf8"));
  });

  it("rejects a file replaced between lstat and open", async () => {
    const repo = initTempRepo();
    const file = path.join(repo, "README.md");
    const open = fs.promises.open;
    const spy = vi.spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
      fs.renameSync(file, path.join(repo, "original.txt"));
      write(repo, "README.md", "replacement");
      return open(...args);
    });
    try {
      await expect(manager.readDiffFileContents(repo, "main", "README.md"))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects a directory link escaping the worktree", async () => {
    const repo = initTempRepo();
    const outside = initTempRepo();
    fs.symlinkSync(outside, path.join(repo, "link"), "junction");
    await expect(manager.readDiffFileContents(repo, "main", "link/README.md"))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("WorktreeManager", () => {
  it("returns no dirty error for a clean checkout", async () => {
    expect(await new WorktreeManager().dirtyError(initTempRepo())).toBeNull();
  });

  it("names the uncommitted files and the total when it refuses a dirty repository", async () => {
    const repo = initTempRepo();
    for (let i = 1; i <= 7; i++) fs.writeFileSync(path.join(repo, `dirty-${i}.txt`), "x");
    fs.writeFileSync(path.join(repo, "README.md"), "edited\n");
    await expect(new WorktreeManager().createWorktree({
      repoPath: repo, baseBranch: "main", taskId: "task_1", worktreeRoot: path.join(repo, "..", `wt-${path.basename(repo)}`)
    })).rejects.toMatchObject({
      code: "REPO_DIRTY", fileCount: 8, files: expect.arrayContaining(["README.md", "dirty-7.txt"])
    });
  });

  it("tells whether a branch has commits of its own", async () => {
    const repo = initTempRepo();
    const wtRoot = path.join(repo, "..", `wt-${path.basename(repo)}`);
    tmpDirs.push(wtRoot);
    const mgr = new WorktreeManager();
    const { worktreePath } = await mgr.createWorktree({ repoPath: repo, baseBranch: "main", taskId: "task_1", worktreeRoot: wtRoot });
    expect(await mgr.hasNewCommits(worktreePath, "main")).toBe(false);
    execFileSync("git", ["commit", "-q", "--no-verify", "--allow-empty", "-m", "work"], { cwd: worktreePath });
    expect(await mgr.hasNewCommits(worktreePath, "main")).toBe(true);
  });

  it("blocks dirty repos, creates isolated worktree, computes diff, and cleans up", async () => {
    const repo = initTempRepo();
    const wtRoot = path.join(repo, "..", `wt-${path.basename(repo)}`);
    tmpDirs.push(wtRoot);
    const mgr = new WorktreeManager();

    expect(await mgr.isDirty(repo)).toBe(false);
    fs.writeFileSync(path.join(repo, "dirty.txt"), "x");
    expect(await mgr.isDirty(repo)).toBe(true);
    await expect(
      mgr.createWorktree({ repoPath: repo, baseBranch: "main", taskId: "task_1", worktreeRoot: wtRoot })
    ).rejects.toThrow(/dirty/i);

    fs.rmSync(path.join(repo, "dirty.txt"));
    const created = await mgr.createWorktree({
      repoPath: repo,
      baseBranch: "main",
      taskId: "task_1",
      worktreeRoot: wtRoot
    });
    expect(fs.existsSync(created.worktreePath)).toBe(true);

    fs.writeFileSync(path.join(created.worktreePath, "README.md"), "updated\n", "utf8");
    const diff = await mgr.getDiff(created.worktreePath);
    expect(diff).toContain("-initial");
    expect(diff).toContain("+updated");

    await mgr.removeWorktree(repo, created.worktreePath, created.branchName);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
  });

  it("rejects taskId with path traversal characters", async () => {
    const repo = initTempRepo();
    const mgr = new WorktreeManager();
    await expect(
      mgr.createWorktree({ repoPath: repo, baseBranch: "main", taskId: "../escape", worktreeRoot: path.join(repo, ".wt") })
    ).rejects.toThrow(/invalid taskId/i);
  });

  it("detects default branch (master) and renders unified diff for untracked text/binary files", async () => {
    const repo = initTempRepo("master");

    const mgr = new WorktreeManager();
    expect(await mgr.detectDefaultBranch(repo)).toBe("master");

    fs.writeFileSync(path.join(repo, "new-file.txt"), "hello untracked\nsecond line\n", "utf8");
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(repo, "late-nul.dat"), Buffer.concat([Buffer.alloc(8192, "x"), Buffer.from([0])]));
    fs.writeFileSync(path.join(repo, "large.txt"), Buffer.alloc(64 * 1024 + 1, "x"));
    fs.writeFileSync(path.join(repo, "new file.txt"), "no newline", "utf8");
    const diff = await mgr.getDiff(repo);
    expect(diff).toContain("--- /dev/null");
    expect(diff).toContain("+++ b/new-file.txt");
    expect(diff).toContain("+hello untracked");
    expect(diff).toContain("Binary files /dev/null and b/bin.dat differ");
    expect(diff).toContain("Binary files /dev/null and b/late-nul.dat differ");
    expect(diff).toContain("Large untracked file omitted (65537 bytes)");
    expect(diff).toContain("+++ b/new file.txt");
    expect(diff).toContain("+no newline\n\\ No newline at end of file");
  });

  it("allows a dirty repository when requested and removes its worktree branch", async () => {
    const repo = initTempRepo();
    const wtRoot = path.join(repo, "..", `wt-${path.basename(repo)}`);
    tmpDirs.push(wtRoot);
    const mgr = new WorktreeManager();
    fs.writeFileSync(path.join(repo, "dirty.txt"), "x");
    const created = await mgr.createWorktree({
      repoPath: repo, baseBranch: "main", taskId: "task_2", worktreeRoot: wtRoot, allowDirty: true
    });
    expect(fs.existsSync(path.join(created.worktreePath, "dirty.txt"))).toBe(false);
    await mgr.removeWorktree(repo, created.worktreePath, created.branchName);
    await mgr.pruneWorktrees(repo);
    const branches = execFileSync("git", ["branch", "--list", created.branchName], { cwd: repo, encoding: "utf8" });
    expect(branches.trim()).toBe("");
  });

  it("includes staged changes in diff and rejects non-git directories", async () => {
    const repo = initTempRepo();
    const mgr = new WorktreeManager();
    const canonical = await mgr.validateRepo(repo);
    expect(path.resolve(canonical)).toBe(fs.realpathSync.native(repo));

    fs.writeFileSync(path.join(repo, "staged.txt"), "staged content\n", "utf8");
    execFileSync("git", ["add", "staged.txt"], { cwd: repo });
    const diff = await mgr.getDiff(repo);
    expect(diff).toContain("+staged content");

    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "acp-nongit-"));
    tmpDirs.push(nonGit);
    await expect(mgr.validateRepo(nonGit)).rejects.toThrow();
  });

  it("forces a/b prefixes and preserves blank context lines despite user diff config", async () => {
    const repo = initTempRepo();
    const mgr = new WorktreeManager();
    fs.writeFileSync(path.join(repo, "blank.txt"), "one\n\ntwo\n", "utf8");
    execFileSync("git", ["add", "blank.txt"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "blank"], { cwd: repo });
    execFileSync("git", ["config", "diff.noprefix", "true"], { cwd: repo });
    execFileSync("git", ["config", "diff.suppressBlankEmpty", "true"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "blank.txt"), "one\n\nthree\n", "utf8");
    const diff = await mgr.getDiff(repo);
    expect(diff).toContain("diff --git a/blank.txt b/blank.txt");
    expect(diff).toContain("\n one\n \n-two\n+three");
  });
});

describe("WorktreeManager merge operations", () => {
  it("diffs against the base, so a worker's own commit stays visible", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, "a.txt", "x\n"); git(wt, "add", "a.txt"); git(wt, "commit", "-m", "worker");
    expect(await manager.getDiff(wt, "main")).toContain("a.txt");
  });

  it("leaves main's own changes out of the diff, also while a merge is in progress", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "main-only.txt", "m\n");
    commitMain(repo, "README.md", "main\n");
    expect(await manager.getDiff(wt, "main")).not.toContain("main-only.txt");
    await manager.startConflictMerge(wt, "main");
    const diff = await manager.getDiff(wt, "main");
    expect(diff).toContain("+<<<<<<<");
    expect(diff).not.toContain("main-only.txt");
  });

  it("keeps upstream commits merged into an imported branch out of its diff", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "pr.txt", "pr\n"); git(wt, "add", "pr.txt"); git(wt, "commit", "-m", "pr");
    const base = { commit: head(wt), upstream: "main" };
    commitMain(repo, "main-only.txt", "m\n");
    git(repo, "update-ref", "refs/remotes/origin/main", head(repo));
    await manager.mergeBase(wt, { commit: head(repo) });
    expect(await manager.getDiff(wt, base)).toBe("");
    expect(await manager.hasNewCommits(wt, base)).toBe(false);
    write(wt, "task.txt", "t\n");
    const diff = await manager.getDiff(wt, base);
    expect(diff).toContain("task.txt");
    expect(diff).not.toContain("main-only.txt");
  });

  it("never commits excluded paths", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, ".env", "S=1\n"); write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", (rel) => matchDenyPath(rel, DEFAULT_DENY_PATHS));
    expect(git(wt, "show", "--name-only", "--format=", "HEAD").trim()).toBe("a.txt");
  });

  it("unstages an excluded path the worker staged and commits deletions and odd names", async () => {
    const { wt } = await repoWithWorktree();
    write(wt, ".env", "S=1\n"); git(wt, "add", "-f", ".env");
    write(wt, "[a] b.txt", "x\n");
    fs.rmSync(path.join(wt, "README.md"));
    expect(await manager.commitAll(wt, "task", (rel) => matchDenyPath(rel, DEFAULT_DENY_PATHS))).toBe(true);
    expect(git(wt, "show", "--name-only", "--format=", "HEAD").trim().split("\n")).toEqual(["README.md", "[a] b.txt"]);
    expect(read(wt, ".env")).toBe("S=1\n");
    expect(await manager.commitAll(wt, "again", (rel) => rel === ".env")).toBe(false);
  });

  it("leaves a junctioned node_modules out of the commit", async () => {
    const { repo, wt } = await repoWithWorktree();
    fs.mkdirSync(path.join(repo, "node_modules"));
    write(repo, "node_modules/dep.js", "dep\n");
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(wt, "node_modules"), "junction");
    write(wt, "a.txt", "x\n");
    await manager.commitAll(wt, "task", () => false);
    expect(git(wt, "show", "--name-only", "--format=", "HEAD").trim()).toBe("a.txt");
  });

  it("refuses leftover conflict markers and concludes a resolved merge", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    await manager.startConflictMerge(wt, "main");
    const before = head(wt);
    await expect(manager.commitAll(wt, "merge", () => false)).rejects.toThrow(/conflict markers.*README\.md/s);
    expect(head(wt)).toBe(before);
    // Keeping the branch's own side leaves nothing staged, yet the merge must still be concluded.
    write(wt, "README.md", "task\n");
    expect(await manager.commitAll(wt, "merge", () => false)).toBe(true);
    expect(head(wt, "HEAD^2")).toBe(head(repo, "main"));
  });

  it("reports a conflict and restores the branch", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "task\n");
    await manager.commitAll(wt, "task", () => false);
    commitMain(repo, "README.md", "main\n");
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: false, conflicts: ["README.md"] });
    expect(git(wt, "status", "--porcelain")).toBe("");
  });

  it("refuses a nested repository instead of committing a bare link to it", async () => {
    const { wt } = await repoWithWorktree();
    const before = head(wt);
    execFileSync("git", ["clone", "-q", wt, path.join(wt, "nested")], { stdio: "pipe" });
    write(wt, "a.txt", "x\n");
    await expect(manager.commitAll(wt, "task", () => false)).rejects.toThrow(/nested git repositor.*nested\//s);
    expect(head(wt)).toBe(before);
  });

  it("marks links to other repositories among the changed files", async () => {
    const { wt } = await repoWithWorktree();
    git(wt, "update-index", "--add", "--cacheinfo", `160000,${head(wt)},sub`);
    git(wt, "commit", "-m", "link");
    write(wt, "a.txt", "x\n"); git(wt, "add", "a.txt"); git(wt, "commit", "-m", "file");
    expect(await manager.listChangedFiles(wt, "main")).toEqual({
      files: expect.arrayContaining(["a.txt", "sub"]), gitlinks: ["sub"], removedGitlinks: []
    });
    git(wt, "rm", "--cached", "sub"); git(wt, "commit", "-m", "unlink");
    expect((await manager.listChangedFiles(wt, "main")).gitlinks).toEqual(["sub"]);
  });

  it("marks submodules that landing would remove, but not ones that were restored", async () => {
    const { repo, wt } = await repoWithWorktree();
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${head(repo)},sub`);
    git(repo, "commit", "-m", "link");
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: true });
    git(wt, "rm", "--cached", "sub"); git(wt, "commit", "-m", "unlink");
    expect(await manager.listChangedFiles(wt, "main")).toEqual({ files: ["sub"], gitlinks: [], removedGitlinks: ["sub"] });
    git(wt, "checkout", "main", "--", "sub"); git(wt, "commit", "-m", "restore");
    expect(await manager.listChangedFiles(wt, "main")).toMatchObject({ gitlinks: [], removedGitlinks: [] });
  });

  it("leaves work that was staged before a failing merge alone", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "staged\n"); git(wt, "add", "README.md");
    commitMain(repo, "README.md", "main\n");
    await expect(manager.startConflictMerge(wt, "main")).rejects.toThrow();
    expect(git(wt, "diff", "--cached", "--name-only").trim()).toBe("README.md");
    expect(read(wt, "README.md")).toBe("staged\n");
  });
});
