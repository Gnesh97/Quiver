// Shared by the worktree-manager test files, which are split so that they run in parallel.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorktreeManager } from "./worktree-manager.js";

export const tmpDirs: string[] = [];

export function initTempRepo(branch = "main"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-repo-"));
  tmpDirs.push(dir);
  execFileSync("git", ["init", "-b", branch], { cwd: dir });
  // Write local config directly instead of spawning git config processes.
  // A global hooksPath of the developer must not replace the hooks under test.
  fs.appendFileSync(path.join(dir, ".git", "config"),
    `[user]\n\temail = test@example.com\n\tname = Test\n[core]\n\tautocrlf = false\n\thooksPath = ${path.join(dir, ".git", "hooks").replace(/\\/g, "/")}\n`);
  fs.writeFileSync(path.join(dir, "README.md"), "initial\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "--no-verify", "-m", "init"], { cwd: dir });
  return dir;
}

export function cleanup(): void {
  while (tmpDirs.length > 0) removeDir(tmpDirs.pop()!);
}

// Windows: a killed git leaves its filter process holding the folder for a few seconds.
// rmSync's own maxRetries does not cover that EPERM.
function removeDir(dir: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 200 || (code !== "EPERM" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export const manager = new WorktreeManager();
export const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
export const write = (dir: string, rel: string, text: string) => fs.writeFileSync(path.join(dir, rel), text);
export const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
export const head = (dir: string, rev = "HEAD") => git(dir, "rev-parse", rev).trim();

export async function repoWithWorktree() {
  const repo = initTempRepo();
  const wtRoot = `${repo}-wt`;
  tmpDirs.push(wtRoot);
  const { worktreePath: wt, branchName: branch } = await manager.createWorktree({
    repoPath: repo, baseBranch: "main", taskId: "task_m", worktreeRoot: wtRoot
  });
  return { repo, wt, branch };
}
export const commitMain = (repo: string, rel: string, text: string) => {
  write(repo, rel, text);
  git(repo, "add", rel);
  git(repo, "commit", "-m", `main ${rel}`);
};

export const hook = (repo: string, name: string, script: string) =>
  fs.writeFileSync(path.join(repo, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
