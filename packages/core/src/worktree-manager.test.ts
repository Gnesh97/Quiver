import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DENY_PATHS } from "@acp/shared";
import { matchDenyPath } from "./worktree-bootstrap.js";
import { removeFolder, WorktreeManager } from "./worktree-manager.js";
import { tmpDirs, initTempRepo, cleanup, manager, git, write, read, head, repoWithWorktree, commitMain, hook } from "./worktree-manager.test.setup.js";

afterEach(cleanup);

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
});

describe("removeFolder", () => {
  afterEach(() => vi.restoreAllMocks());
  const refused = (code: string) => Object.assign(new Error(code), { code });

  it("retries a removal that Windows refuses", async () => {
    const dir = initTempRepo();
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(refused("EPERM")).mockRejectedValueOnce(refused("EPERM"));
    await removeFolder(dir, { delayMs: 1 });
    expect(rm).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("gives up after the last attempt, and at once on other errors", async () => {
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValue(refused("EBUSY"));
    await expect(removeFolder("x", { attempts: 3, delayMs: 1 })).rejects.toThrow("EBUSY");
    expect(rm).toHaveBeenCalledTimes(3);
    rm.mockClear().mockRejectedValue(refused("EIO"));
    await expect(removeFolder("x", { delayMs: 1 })).rejects.toThrow("EIO");
    expect(rm).toHaveBeenCalledTimes(1);
  });
});

describe("a git removal that fails half way", () => {
  // git is replaced by a shell script, which Windows would not run.
  it.skipIf(process.platform === "win32")("is finished when git already forgot the worktree", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "acp-git-"));
    tmpDirs.push(bin);
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
if [ "$1 $2" = "worktree remove" ]; then rm -rf "${path.join(repo, ".git", "worktrees", "task_m")}"; echo "error: failed to delete" >&2; exit 255; fi
exec ${real} "$@"
`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    try {
      await manager.removeWorktree(repo, wt, branch);
    } finally {
      process.env.PATH = PATH;
    }
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("removeWorktree with discardCommits", () => {
  it("removes commits that are on no other branch only when told to", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    write(wt, "work.txt", "x");
    git(wt, "add", ".");
    git(wt, "commit", "-m", "work");
    await expect(manager.removeWorktree(repo, wt, branch)).rejects.toMatchObject({ code: "UNLANDED" });
    await manager.removeWorktree(repo, wt, branch, true, true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("removeWorktree when git refuses to delete the branch", () => {
  it("reports it only when told to discard commits", async () => {
    const { repo, wt, branch } = await repoWithWorktree();
    const lock = path.join(repo, ".git", "refs", "heads", `${branch}.lock`);
    fs.writeFileSync(lock, "");
    await expect(manager.removeWorktree(repo, wt, branch, true, true)).rejects.toThrow(branch);
    await manager.removeWorktree(repo, wt, branch);
    fs.rmSync(lock);
    await manager.removeWorktree(repo, wt, branch, true, true);
    expect(git(repo, "branch", "--list", branch)).toBe("");
  });
});

describe("unstageSnapshot", () => {
  it("turns a snapshot commit back into uncommitted changes", async () => {
    const { wt, mgr } = await (async () => ({ ...(await repoWithWorktree()), mgr: new WorktreeManager() }))();
    write(wt, "gone.txt", "gone\n");
    git(wt, "add", "gone.txt");
    git(wt, "commit", "-m", "work");
    const base = head(wt);
    write(wt, "README.md", "changed\n");
    fs.rmSync(path.join(wt, "gone.txt"));
    write(wt, "new.txt", "new\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "checkpoint");

    await mgr.unstageSnapshot(wt);

    expect(head(wt)).toBe(base);
    expect(git(wt, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" D gone.txt", " M README.md", "?? new.txt"]);
  });
});
