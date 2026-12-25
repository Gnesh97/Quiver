import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BranchRebaseStatus {
  status: "up_to_date" | "behind_clean" | "conflict";
  ahead: number;
  behind: number;
  conflictingFiles: string[];
}

async function runGit(args: string[], cwd: string): Promise<string> {
  return (await execFileAsync("git", args, { cwd, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024 })).stdout;
}

/**
 * Whether branchRef could take in targetRef without conflicts. Read-only for the user: the trial merge only
 * adds objects to the repository, so the working tree, the index and HEAD stay as they are.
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
    await runGit(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", targetRef, branchRef], repoPath);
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
