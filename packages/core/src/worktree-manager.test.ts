import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
