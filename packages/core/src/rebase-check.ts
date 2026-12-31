import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { BranchRebaseStatus } from "@acp/shared";
import { resolveExecutable } from "./process-tree.js";

const execFileAsync = promisify(execFile);

export type { BranchRebaseStatus };

async function runGit(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
  const options = { cwd, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: 30_000,
    env: { ...process.env, ...env } };
  const git = resolveExecutable("git", args, { cwd });
  return (await execFileAsync(git.command, git.args, options)).stdout;
}

/** Git options under which a merge runs no program of the user's: a file that needs one counts as a conflict. */
export async function inertMergeOptions(repoPath: string): Promise<string[]> {
  let names = "";
  try {
    names = await runGit(["config", "-z", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"], repoPath);
  } catch (err: unknown) {
    // 1: no driver is configured.
    if ((err as { code?: unknown }).code !== 1) throw err;
  }
  // renormalize would run the clean and smudge filters.
  return ["merge.renormalize=false", ...names.split("\0").filter(Boolean).map((name) => `${name}=false`)].flatMap((option) => ["-c", option]);
}

/** merge-tree writes the result as objects. They go to a throwaway folder that reads the repository's own. */
async function trialMerge(repoPath: string, targetRef: string, branchRef: string): Promise<void> {
  const objects = path.resolve(repoPath, (await runGit(["rev-parse", "--git-path", "objects"], repoPath)).trim());
  const options = await inertMergeOptions(repoPath);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-merge-check-"));
  try {
    await runGit([...options, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", targetRef, branchRef], repoPath,
      { GIT_OBJECT_DIRECTORY: tmp, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Whether branchRef, a branch or commit, could take in targetRef without conflicts. Writes nothing to the repository
 * and runs no merge driver.
 */
export async function checkBranchRebaseStatus(repoPath: string, targetRef: string, branchRef: string): Promise<BranchRebaseStatus> {
  for (const ref of [targetRef, branchRef]) {
    // git would read it as an option.
    if (ref.startsWith("-")) throw new Error(`Invalid ref: ${ref}`);
  }
  const counts = await runGit(["rev-list", "--left-right", "--count", `${targetRef}...${branchRef}`, "--"], repoPath);
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number) as [number, number];
  if (behind === 0) return { status: "up_to_date", ahead, behind, conflictingFiles: [] };

  try {
    await trialMerge(repoPath, targetRef, branchRef);
    return { status: "behind_clean", ahead, behind, conflictingFiles: [] };
  } catch (err: unknown) {
    const { code, stdout } = err as { code?: unknown; stdout?: string };
    // An older git only knows the three-argument merge-tree and answers with its usage.
    if (code === 129) throw new Error("Checking for merge conflicts needs git 2.38 or newer", { cause: err });
    if (code !== 1) throw err;
    // The first field is the merged tree, the rest are the files.
    const conflictingFiles = stdout!.split("\0").slice(1).filter(Boolean);
    return { status: "conflict", ahead, behind, conflictingFiles };
  }
}
