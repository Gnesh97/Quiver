import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DENY_PATHS } from "@acp/shared";
import { matchDenyPath } from "./worktree-bootstrap.js";
import { WorktreeManager } from "./worktree-manager.js";

const tmpDirs: string[] = [];

function initTempRepo(branch = "main"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-repo-"));
  tmpDirs.push(dir);
  execFileSync("git", ["init", "-b", branch], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "initial\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  const tree = execFileSync("git", ["write-tree"], { cwd: dir, encoding: "utf8" }).trim();
  const commit = execFileSync("git", ["commit-tree", tree, "-m", "init"], { cwd: dir, encoding: "utf8" }).trim();
  execFileSync("git", ["update-ref", "HEAD", commit], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorktreeManager", () => {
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
});

describe("WorktreeManager merge operations", () => {
  const manager = new WorktreeManager();
  const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  const write = (dir: string, rel: string, text: string) => fs.writeFileSync(path.join(dir, rel), text);
  const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
  const head = (dir: string, rev = "HEAD") => git(dir, "rev-parse", rev).trim();

  async function repoWithWorktree() {
    const repo = initTempRepo();
    git(repo, "config", "core.autocrlf", "false");
    // A global hooksPath of the developer must not replace the hooks under test.
    git(repo, "config", "core.hooksPath", path.join(repo, ".git", "hooks"));
    git(repo, "reset", "--hard");
    const wtRoot = `${repo}-wt`;
    tmpDirs.push(wtRoot);
    const { worktreePath: wt, branchName: branch } = await manager.createWorktree({
      repoPath: repo, baseBranch: "main", taskId: "task_m", worktreeRoot: wtRoot
    });
    return { repo, wt, branch };
  }
  const commitMain = (repo: string, rel: string, text: string) => {
    write(repo, rel, text);
    git(repo, "add", rel);
    git(repo, "commit", "-m", `main ${rel}`);
  };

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

  const hook = (repo: string, name: string, script: string) =>
    fs.writeFileSync(path.join(repo, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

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

  it("kills a hanging hook of a commit or merge in the worktree", async () => {
    const { repo, wt } = await repoWithWorktree();
    const impatient = new WorktreeManager(2000);
    const survived = `${repo}-wt/survived`;
    const hang = `sleep 6; touch "${survived.replace(/\\/g, "/")}"`;
    write(wt, "a.txt", "x\n");
    hook(repo, "pre-commit", hang);
    await expect(impatient.commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit"));
    // The kill leaves nothing behind that would block the next attempt.
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
    commitMain(repo, "b.txt", "b\n");
    hook(repo, "pre-merge-commit", hang);
    await expect(impatient.mergeBase(wt, "main")).rejects.toThrow(/timed out/);
    // Main's changes must not stay staged: the next commit would take them for the task's own.
    expect(git(wt, "status", "--porcelain")).toBe("");
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(fs.existsSync(survived)).toBe(false);
  // About 22 s on a Windows runner, and twice that when the other test files keep it busy.
  }, 120_000);

  it("leaves work that was staged before a failing merge alone", async () => {
    const { repo, wt } = await repoWithWorktree();
    write(wt, "README.md", "staged\n"); git(wt, "add", "README.md");
    commitMain(repo, "README.md", "main\n");
    await expect(manager.startConflictMerge(wt, "main")).rejects.toThrow();
    expect(git(wt, "diff", "--cached", "--name-only").trim()).toBe("README.md");
    expect(read(wt, "README.md")).toBe("staged\n");
  });

  it("kills a hanging filter and removes the index lock it leaves, but not an older one", async () => {
    const { repo, wt } = await repoWithWorktree();
    const impatient = new WorktreeManager(2000);
    const lock = path.resolve(wt, git(wt, "rev-parse", "--git-path", "index.lock").trim());
    const filter = (kind: string, command: string) => git(repo, "config", `filter.slow.${kind}`, command);
    filter("clean", "cat"); filter("smudge", "sleep 6");
    commitMain(repo, ".gitattributes", "*.slow filter=slow\n");
    commitMain(repo, "x.slow", "x\n");
    await expect(impatient.mergeBase(wt, "main")).rejects.toThrow(/timed out/);
    expect(fs.existsSync(lock)).toBe(false);
    filter("smudge", "cat");
    // As the merge queue does; the killed merge had already written some of main's files.
    await manager.commitAll(wt, "task", () => false);
    expect(await manager.mergeBase(wt, "main")).toEqual({ ok: true });

    filter("clean", "sleep 6");
    write(wt, "y.slow", "y\n");
    await expect(impatient.commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    expect(fs.existsSync(lock)).toBe(false);
    filter("clean", "cat");
    fs.writeFileSync(lock, "");
    await expect(manager.commitAll(wt, "task", () => false)).rejects.toThrow(/index\.lock/);
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(lock);
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
  }, 60_000);

  it("removes the other locks a killed git leaves, but not an older one or one of a branch that is not the task's", async () => {
    const { repo, wt } = await repoWithWorktree();
    const lock = (name: string) => path.resolve(wt, git(wt, "rev-parse", "--git-path", name).trim());
    const branch = git(wt, "symbolic-ref", "HEAD").trim();
    const [head, orig, own, main] = ["HEAD.lock", "ORIG_HEAD.lock", `${branch}.lock`, "refs/heads/main.lock"].map(lock);
    fs.writeFileSync(orig!, "");
    fs.utimesSync(orig!, new Date(0), new Date(0));
    write(wt, "a.txt", "x\n");
    // The hook stands for a git that dies while it holds them. exec, as Git Bash hides a child of its shell from the kill.
    hook(repo, "pre-commit", `${[head, own, main].map((file) => `: > "${file!.replace(/\\/g, "/")}"`).join("; ")}; exec sleep 6`);
    await expect(new WorktreeManager(2000).commitAll(wt, "task", () => false)).rejects.toThrow(/timed out/);
    expect([head, own, orig, main].map((file) => fs.existsSync(file!))).toEqual([false, false, true, true]);
    for (const file of [orig, main]) fs.rmSync(file!);
    fs.rmSync(path.join(repo, ".git", "hooks", "pre-commit"));
    expect(await manager.commitAll(wt, "task", () => false)).toBe(true);
  }, 40_000);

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
