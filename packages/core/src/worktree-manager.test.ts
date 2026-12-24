import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
    expect(path.resolve(canonical)).toBe(path.resolve(repo));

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
