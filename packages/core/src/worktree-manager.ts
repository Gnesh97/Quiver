import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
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

export class WorktreeManager {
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

  async getDiff(worktreePath: string): Promise<string> {
    const trackedDiff = await runGit(["-c", "core.quotePath=false", "diff", "HEAD"], worktreePath);
    const untracked = await runGit(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"], worktreePath);
    const root = path.resolve(worktreePath);
    const untrackedList = untracked.split("\0").filter(Boolean).filter((f) => {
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
    if (untrackedList.length === 0) return trackedDiff;
    const untrackedDiffs = untrackedList.map((f) => this.formatUntrackedFileDiff(worktreePath, f)).join("\n");
    return trackedDiff ? `${trackedDiff}\n${untrackedDiffs}` : untrackedDiffs;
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
