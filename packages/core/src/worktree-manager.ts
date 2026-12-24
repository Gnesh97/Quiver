import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { killProcessTree, spawnProcess } from "./process-tree.js";

const execFileAsync = promisify(execFile);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_HOOK_TIMEOUT_MS = 10 * 60_000;
// The end explains a failure, and reports to the inbox are cut at 4000 characters.
const MAX_ERROR_OUTPUT = 3000;
const GITLINK_MODE = "160000";
const CONFLICT_MARKER_RE = /^(?:<{7}|>{7}) /m;
// User settings that would stash edits or replay recorded resolutions behind our back.
const MERGE = ["-c", "merge.autoStash=false", "-c", "rerere.enabled=false", "merge", "--no-edit"];

async function runGit(args: string[], cwd: string, stdin?: string): Promise<string> {
  const result = execFileAsync("git", args, { cwd, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  if (stdin !== undefined) {
    // A git that exits early closes the pipe; its exit code carries the error.
    result.child.stdin!.on("error", () => {});
    result.child.stdin!.end(stdin);
  }
  return (await result).stdout;
}

/** For commands that run hooks or may prompt for a signing key: the whole process tree is killed after timeoutMs. */
function runGitWithTimeout(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess("git", args, { cwd });
    let output = "";
    let timedOut = false;
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-MAX_ERROR_OUTPUT); });
    }
    const fail = (reason: string) => reject(new Error(`git ${args.join(" ")} ${reason}\n${output}`));
    const finish = (code: number | null) => (code === 0 ? resolve() : fail(`failed with exit code ${code}`));
    const timer = setTimeout(() => {
      // git itself is done; only a background process started by a hook still holds the pipes.
      if (child.exitCode !== null) return finish(child.exitCode);
      timedOut = true;
      void killProcessTree(child.pid!)
        .catch((err: unknown) => console.error("[acp-core] killing git failed:", err))
        .then(() => fail(`timed out after ${timeoutMs / 1000}s, e.g. in a hook or a signing prompt`));
    }, timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      // Otherwise the timeout handler reports it, once the whole tree is gone.
      if (!timedOut) finish(code);
    });
  });
}

const splitNul = (out: string): string[] => out.split("\0").filter(Boolean);

/** Paths go through stdin, literally: long lists exceed the Windows command line and names may hold glob characters. */
async function runGitOnPaths(args: string[], paths: string[], cwd: string): Promise<void> {
  if (paths.length === 0) return;
  await runGit(["--literal-pathspecs", ...args, "--pathspec-from-file=-", "--pathspec-file-nul"], cwd, paths.join("\0"));
}

export interface CreateWorktreeInput {
  repoPath: string;
  baseBranch: string;
  taskId: string;
  worktreeRoot: string;
  allowDirty?: boolean;
}

export interface CreatedWorktree {
  worktreePath: string;
  branchName: string;
}

export type MergeBaseResult = { ok: true } | { ok: false; conflicts: string[] };

export interface ChangedFiles {
  files: string[];
  /** Those that were made to point to a commit of another repository. */
  gitlinks: string[];
}

export class WorktreeManager {
  /** hookTimeoutMs bounds commits and merges in task worktrees. */
  constructor(private readonly hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS) {}

  async validateRepo(repoPath: string): Promise<string> {
    if (!fs.existsSync(repoPath)) {
      throw new Error(`Repository path does not exist: ${repoPath}`);
    }
    const topLevel = (await runGit(["rev-parse", "--show-toplevel"], repoPath)).trim();
    if (!topLevel) {
      throw new Error(`Not a valid git repository: ${repoPath}`);
    }
    return path.resolve(topLevel);
  }

  async detectDefaultBranch(repoPath: string): Promise<string> {
    try {
      const name = (await runGit(["symbolic-ref", "--short", "HEAD"], repoPath)).trim();
      return name || "main";
    } catch {
      return "main";
    }
  }

  async isDirty(repoPath: string): Promise<boolean> {
    const out = await runGit(["status", "--porcelain"], repoPath);
    return out.trim().length > 0;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
    if (!SAFE_ID_RE.test(input.taskId)) {
      throw new Error(`Invalid taskId for worktree: ${input.taskId}`);
    }
    if (!input.allowDirty && (await this.isDirty(input.repoPath))) {
      throw Object.assign(new Error("Repository has uncommitted changes (dirty working tree). Commit or stash first."),
        { code: "REPO_DIRTY" });
    }

    const resolvedRoot = path.resolve(input.worktreeRoot);
    const worktreePath = path.resolve(resolvedRoot, input.taskId);
    if (path.dirname(worktreePath) !== resolvedRoot) {
      throw new Error("Worktree path escapes worktreeRoot");
    }

    fs.mkdirSync(resolvedRoot, { recursive: true });
    const branchName = `acp/${input.taskId}`;
    await runGit(["worktree", "add", "-b", branchName, "--", worktreePath, input.baseBranch], input.repoPath);
    return { worktreePath, branchName };
  }

  private formatUntrackedFileDiff(worktreePath: string, relPath: string): string {
    const MAX_BYTES = 64 * 1024;
    const fullPath = path.join(worktreePath, relPath);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile()) {
      return `diff --git a/${relPath} b/${relPath}\n# Non-regular untracked file omitted\n`;
    }
    if (stat.size > MAX_BYTES) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n# Large untracked file omitted (${stat.size} bytes)\n`;
    }
    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary files /dev/null and b/${relPath} differ\n`;
    }
    const text = buf.toString("utf8");
    const header = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n`;
    if (text.length === 0) return header;
    const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    const body = lines.map((l) => `+${l}`).join("\n");
    const newlineMarker = text.endsWith("\n") ? "" : "\\ No newline at end of file\n";
    return `${header}--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n${newlineMarker}`;
  }

  /** Changes of the task itself: commits the worker made count, commits that came from the base branch do not. */
  async getDiff(worktreePath: string, baseBranch?: string): Promise<string> {
    const base = (await this.mergeInProgress(worktreePath))
      ? "MERGE_HEAD"
      : baseBranch ? (await runGit(["merge-base", "HEAD", `refs/heads/${baseBranch}`], worktreePath)).trim() : "HEAD";
    const trackedDiff = await runGit(["-c", "core.quotePath=false", "diff", base], worktreePath);
    const untrackedList = await this.listUntracked(worktreePath);
    if (untrackedList.length === 0) return trackedDiff;
    const untrackedDiffs = untrackedList.map((f) => this.formatUntrackedFileDiff(worktreePath, f)).join("\n");
    return trackedDiff ? `${trackedDiff}\n${untrackedDiffs}` : untrackedDiffs;
  }

  private async listUntracked(worktreePath: string): Promise<string[]> {
    const root = path.resolve(worktreePath);
    return splitNul(await runGit(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath)).filter((f) => {
      try {
        // Git for Windows can enumerate files below an NTFS junction.
        for (let fullPath = path.join(root, f); fullPath !== root; fullPath = path.dirname(fullPath)) {
          if (fs.lstatSync(fullPath).isSymbolicLink()) return false;
        }
        return true;
      } catch {
        return false;
      }
    });
  }

  private async mergeInProgress(worktreePath: string): Promise<boolean> {
    try {
      await runGit(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], worktreePath);
      return true;
    } catch {
      return false;
    }
  }

  /** Commits the worktree and concludes a merge in progress. Returns false when there was nothing to commit. */
  async commitAll(worktreePath: string, message: string, exclude: (rel: string) => boolean): Promise<boolean> {
    const untracked = (await this.listUntracked(worktreePath)).filter((rel) => !exclude(rel));
    // git lists a nested repository as one directory and would commit only a link to it, losing its contents.
    const nested = untracked.filter((rel) => rel.endsWith("/"));
    if (nested.length > 0) throw new Error(`The worktree contains nested git repositories, which cannot be merged:\n${nested.join("\n")}`);
    const merging = await this.mergeInProgress(worktreePath);
    await runGit(["add", "--update"], worktreePath);
    await runGitOnPaths(["add"], untracked, worktreePath);
    const listStaged = async () =>
      splitNul(await runGit(["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"], worktreePath));
    // During a merge an excluded path takes the incoming version; HEAD's would revert the other branch.
    await runGitOnPaths(["reset", "--quiet", merging ? "MERGE_HEAD" : "HEAD"], (await listStaged()).filter(exclude), worktreePath);

    const staged = await listStaged();
    const unresolved = this.findConflictMarkers(worktreePath, staged);
    if (unresolved.length > 0) throw new Error(`Files still contain conflict markers:\n${unresolved.join("\n")}`);
    if (staged.length === 0 && !merging) return false;
    await runGitWithTimeout(["commit", "--quiet", "-m", message], worktreePath, this.hookTimeoutMs);
    return true;
  }

  findConflictMarkers(worktreePath: string, files: string[]): string[] {
    return files.filter((rel) => {
      const file = path.join(worktreePath, rel);
      return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && CONFLICT_MARKER_RE.test(fs.readFileSync(file, "utf8"));
    });
  }

  /** Merges the branch into the worktree. A conflict is reported and the merge undone. */
  async mergeBase(worktreePath: string, branch: string): Promise<MergeBaseResult> {
    const conflicts = await this.startConflictMerge(worktreePath, branch);
    if (conflicts.length === 0) return { ok: true };
    await this.abortMerge(worktreePath);
    return { ok: false, conflicts };
  }

  /** Merges the branch into the worktree. Conflict markers stay in place; returns the conflicting files. */
  async startConflictMerge(worktreePath: string, branch: string): Promise<string[]> {
    try {
      await runGitWithTimeout([...MERGE, "--ff", `refs/heads/${branch}`], worktreePath, this.hookTimeoutMs);
      return [];
    } catch (err: unknown) {
      const conflicts = await this.listUnmerged(worktreePath);
      if (conflicts.length === 0) throw err;
      return conflicts;
    }
  }

  private async listUnmerged(worktreePath: string): Promise<string[]> {
    return splitNul(await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], worktreePath));
  }

  /** Without conflict markers the merge may be a finished resolution, so it stays for the next commitAll. */
  async abortUnresolvedMerge(worktreePath: string): Promise<void> {
    if (this.findConflictMarkers(worktreePath, await this.listUnmerged(worktreePath)).length > 0) await this.abortMerge(worktreePath);
  }

  private async abortMerge(worktreePath: string): Promise<void> {
    await runGit(["merge", "--abort"], worktreePath);
  }

  async headCommit(worktreePath: string): Promise<string> {
    return (await runGit(["rev-parse", "HEAD"], worktreePath)).trim();
  }

  /** Files that landing the worktree's HEAD would change on the branch, plus those only its commits touch. */
  async listChangedFiles(worktreePath: string, branch: string): Promise<ChangedFiles> {
    const raw = ["--raw", "--no-renames", "--ignore-submodules=none", "-z"];
    const net = await runGit(["diff", ...raw, `refs/heads/${branch}...HEAD`], worktreePath);
    const history = await runGit(["log", "-c", "--format=", ...raw, `refs/heads/${branch}..HEAD`], worktreePath);
    const files = new Set<string>();
    const gitlinks = new Set<string>();
    // Pairs of ":<old mode> <new mode> ..." and path; a merge has one colon and one old mode per parent.
    const fields = [...splitNul(net), ...splitNul(history)];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [meta, file] = [fields[i]!, fields[i + 1]!];
      files.add(file);
      if (meta.split(" ")[meta.lastIndexOf(":") + 1] === GITLINK_MODE) gitlinks.add(file);
    }
    return { files: [...files], gitlinks: [...gitlinks] };
  }

  /** True when removing the worktree and its branch would lose commits. */
  async hasUnlandedCommits(worktreePath: string, mainBranch: string, branchName: string): Promise<boolean> {
    const mainRef = `refs/heads/${mainBranch}`;
    const ahead = await runGit(["rev-list", "--max-count=1", `${mainRef}..HEAD`], worktreePath);
    const branch = await runGit(["for-each-ref", `--no-merged=${mainRef}`, `refs/heads/${branchName}`], worktreePath);
    return (ahead + branch).trim() !== "";
  }

  /**
   * Fast-forwards mainBranch to branchName (any commit-ish) in the user's repository. Everything that could
   * overwrite their files makes git refuse. Rejects with code MAIN_MOVED when main is not an ancestor.
   */
  async land(repoPath: string, mainBranch: string, branchName: string): Promise<void> {
    const mainRef = `refs/heads/${mainBranch}`;
    const [current, checkedOutAt] = (await runGit(
      ["for-each-ref", "--format=%(objectname)%00%(worktreepath)", mainRef], repoPath)).trim().split("\0");
    if (!current) throw new Error(`Branch ${mainBranch} does not exist`);
    const next = (await runGit(["rev-parse", "--verify", "--end-of-options", `${branchName}^{commit}`], repoPath)).trim();
    try {
      await runGit(["merge-base", "--is-ancestor", current, next], repoPath);
    } catch (err: unknown) {
      if ((err as { code?: unknown }).code !== 1) throw err;
      throw Object.assign(new Error(`${mainBranch} has moved since it was merged`), { code: "MAIN_MOVED" });
    }

    const head = (await runGit(["rev-parse", "--symbolic-full-name", "HEAD"], repoPath)).trim();
    if (head === mainRef) {
      // No timeout: killing git here could leave the user's files half updated.
      await runGit([...MERGE, "--ff-only", "--no-squash", "--no-overwrite-ignore", next], repoPath);
      await this.assertLanded(repoPath, mainRef, next);
      return;
    }
    // On a case-insensitive disk HEAD may name the same branch in another case, which git does not report as checked out.
    if (checkedOutAt || head.toLowerCase() === mainRef.toLowerCase()) {
      throw new Error(`${mainBranch} is checked out in another worktree: ${checkedOutAt || repoPath}`);
    }
    // A rebase of main detaches HEAD, so git no longer reports the branch as checked out.
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      const file = path.resolve(repoPath, (await runGit(["rev-parse", "--git-path", `${dir}/head-name`], repoPath)).trim());
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() === mainRef) {
        throw new Error(`${mainBranch} is being rebased`);
      }
    }
    await runGit(["update-ref", "-m", "acp: land task", mainRef, next, current], repoPath);
    await this.assertLanded(repoPath, mainRef, next);
  }

  /** User configuration can make git exit 0 without moving the branch. */
  private async assertLanded(repoPath: string, mainRef: string, commit: string): Promise<void> {
    const actual = (await runGit(["rev-parse", "--verify", mainRef], repoPath)).trim();
    if (actual !== commit) throw new Error(`${mainRef} did not move to ${commit}; it is at ${actual}`);
  }

  async removeWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    await runGit(["worktree", "remove", "--force", "--", worktreePath], repoPath);
    await this.pruneWorktrees(repoPath);
    if (branchName) {
      try {
        await runGit(["branch", "-D", "--", branchName], repoPath);
      } catch {
        // Branch may already be removed or merged
      }
    }
  }

  async pruneWorktrees(repoPath: string): Promise<void> {
    await runGit(["worktree", "prune"], repoPath);
  }
}
