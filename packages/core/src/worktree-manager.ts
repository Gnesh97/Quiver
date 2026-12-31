import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { childEnv, killProcessTree, resolveExecutable, runProcess, spawnProcess } from "./process-tree.js";
import { inertMergeOptions } from "./rebase-check.js";
import { WorktreeBootstrapManager } from "./worktree-bootstrap.js";

const execFileAsync = promisify(execFile);
const MAX_INLINE_BYTES = 1_048_576;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A branch, or a fixed commit plus what was merged in later from origin/<upstream>. */
export type WorktreeBase = string | { commit: string; upstream?: string };

function baseRef(base: WorktreeBase): string {
  if (typeof base === "string") return `refs/heads/${base}`;
  if (!GIT_OID_RE.test(base.commit)) throw new Error("Invalid Git commit.");
  return base.commit;
}

function inlineTooLarge(): Error {
  return Object.assign(new Error("File is too large to expand inline."), { code: "BAD_REQUEST" });
}

export function validateDiffRelPath(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.includes("\0") ||
      path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split(process.platform === "win32" ? /[\\/]/ : "/");
  return !segments[0] || segments.includes("..") ? null : value;
}

function diffPath(value: string): string {
  const validated = validateDiffRelPath(value);
  if (validated === null) {
    throw Object.assign(new Error("Invalid file path."), { code: "BAD_REQUEST" });
  }
  return validated;
}

function checkInlineSize(size: number): void {
  if (size > MAX_INLINE_BYTES) throw inlineTooLarge();
}

function decodeInline(buffer: Buffer): string {
  checkInlineSize(buffer.length);
  if (buffer.subarray(0, 8192).includes(0)) {
    throw Object.assign(new Error("Binary file cannot be expanded inline."), { code: "BAD_REQUEST" });
  }
  return buffer.toString("utf8");
}

function forbiddenFile(): Error {
  return Object.assign(new Error("File cannot be expanded."), { code: "FORBIDDEN" });
}

async function readCurrentFile(
  worktreePath: string, relPath: string, isProtected?: (relPath: string) => boolean
): Promise<string> {
  if (isProtected?.(relPath)) throw forbiddenFile();
  const realRoot = await fs.promises.realpath(worktreePath);
  const candidate = path.resolve(realRoot, relPath);
  const prefix = realRoot + path.sep;
  if (!candidate.startsWith(prefix)) throw forbiddenFile();
  try {
    const target = await fs.promises.realpath(candidate);
    if (!target.startsWith(prefix) || isProtected?.(path.relative(realRoot, target))) throw forbiddenFile();
    const entry = await fs.promises.lstat(target, { bigint: true });
    if (entry.isSymbolicLink()) throw forbiddenFile();
    if (!entry.isFile()) {
      throw Object.assign(new Error("Expected a regular file."), { code: "BAD_REQUEST" });
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const handle = await fs.promises.open(target, flags);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino) throw forbiddenFile();
      // O_NOFOLLOW only covers the final component. Recheck parent links after opening.
      if (await fs.promises.realpath(target) !== target) throw forbiddenFile();
      checkInlineSize(Number(stat.size));
      const buffer = Buffer.alloc(MAX_INLINE_BYTES + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return decodeInline(buffer.subarray(0, total));
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    if ((err as NodeJS.ErrnoException).code === "ELOOP") throw forbiddenFile();
    throw err;
  }
}

async function readBaseFile(worktreePath: string, base: string, previous: string): Promise<string> {
  const gitPath = process.platform === "win32" ? previous.replace(/\\/g, "/") : previous;
  const git = resolveExecutable("git", ["show", `${base}:${gitPath}`], { cwd: worktreePath });
  try {
    const { stdout } = await execFileAsync(git.command, git.args, {
      cwd: worktreePath, shell: false, windowsHide: true, encoding: "buffer",
      maxBuffer: 2 * MAX_INLINE_BYTES, timeout: 5_000
    });
    return decodeInline(stdout);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === "number" && code !== 0) return "";
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw inlineTooLarge();
    throw err;
  }
}
const DEFAULT_HOOK_TIMEOUT_MS = 10 * 60_000;
// The end explains a failure, and reports to the inbox are cut at 4000 characters.
const MAX_ERROR_OUTPUT = 3000;
const DEFAULT_LAND_WARNING_MS = 60_000;
const GITLINK_MODE = "160000";
const TASK_BRANCH_PREFIX = "acp/";
const CONFLICT_MARKER_RE = /^(?:<{7}|>{7}) .*$/gm;
// Package managers own these; walking them for repositories takes too long.
const PACKAGE_DIRS = new Set(["node_modules", ".venv"]);
// User settings that would stash edits or replay recorded resolutions behind our back.
const MERGE = ["-c", "merge.autoStash=false", "-c", "rerere.enabled=false", "merge", "--no-edit"];

async function runGit(args: string[], cwd: string, maxBuffer = 10 * 1024 * 1024): Promise<string> {
  const git = resolveExecutable("git", args, { cwd });
  return (await execFileAsync(git.command, git.args, { cwd, shell: false, windowsHide: true, maxBuffer })).stdout;
}

/** For git that talks to the remote: it may hang, and must never wait for a password nobody can type. */
async function runRemoteGit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return (await runProcess("git", args, { cwd, env: childEnv({ GIT_TERMINAL_PROMPT: "0" }), timeoutMs })).stdout;
}

const RETRY_REMOVAL = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/** Deletes a folder and retries what Windows refuses while a file is still in use. Links are removed, never followed. */
export async function removeFolder(dir: string, { attempts = 8, delayMs = 250 } = {}): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fs.promises.rm(dir, { recursive: true, force: true });
    } catch (err: unknown) {
      if (attempt >= attempts || !RETRY_REMOVAL.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Whether git still knows the folder as a worktree. A removal that failed half way can leave a .git file that points nowhere. */
function isWorktree(dir: string): boolean {
  const dotGit = path.join(dir, ".git");
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
  if (!stat?.isFile()) return stat !== undefined;
  const gitDir = /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
  return !gitDir || fs.existsSync(path.resolve(dir, gitDir));
}

/** A killed git leaves its lock files behind, which block every later command in the worktree. */
async function removeOwnLocks(worktreePath: string, createdAfter: number): Promise<void> {
  // Only linked worktrees have a .git file; the user's own checkout is never touched.
  if (!fs.statSync(path.join(worktreePath, ".git")).isFile()) return;
  const locks = ["index.lock", "HEAD.lock", "ORIG_HEAD.lock"];
  // Branches are shared with the user's checkout; only the task's own is ours.
  const branch = (await runGit(["rev-parse", "--symbolic-full-name", "HEAD"], worktreePath)).trim();
  if (branch.startsWith(`refs/heads/${TASK_BRANCH_PREFIX}`)) locks.push(`${branch}.lock`);
  for (const name of locks) {
    const lock = path.resolve(worktreePath, (await runGit(["rev-parse", "--git-path", name], worktreePath)).trim());
    // An older lock belongs to another process. One second allows for coarse file times.
    const stat = fs.statSync(lock, { throwIfNoEntry: false });
    if (stat && stat.mtimeMs >= createdAfter - 1000) fs.rmSync(lock, { force: true });
  }
}

/**
 * For commands in task worktrees that run hooks or filters or may prompt for a signing key:
 * the whole process tree is killed after timeoutMs. Never use it in the user's own checkout.
 */
function runGitWithTimeout(args: string[], cwd: string, timeoutMs: number, stdin?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawnProcess("git", args, { cwd, stdin });
    const closed = new Promise<boolean>((done) => child.once("close", () => done(true)));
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
        // Closed pipes prove that git's children are gone too; until then the lock may still be in use.
        .then(() => Promise.race([closed, new Promise<boolean>((done) => setTimeout(() => done(false), 2000))]))
        .then((gone) => (gone ? removeOwnLocks(cwd, startedAt) : console.error("[acp-core] a process of the killed git is still alive; leftover lock files are not removed")))
        .catch((err: unknown) => console.error("[acp-core] killing git failed:", err))
        .then(() => fail(`timed out after ${timeoutMs / 1000}s, e.g. in a hook, a filter or a signing prompt`));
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

/** The topmost link on the path, or null. Git for Windows can enumerate files below an NTFS junction. */
function linkOn(root: string, rel: string): string | null {
  const parts = rel.replace(/\/$/, "").split("/");
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join("/");
    if (isLink(path.join(root, part))) return part;
  }
  return null;
}

const isLink = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** A problem in the task's own content, which an agent can fix. Any other failure is git's or the environment's. */
const contentError = (message: string): Error => Object.assign(new Error(message), { code: "TASK_CONTENT" });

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
  /** Submodules of the branch that landing would remove. */
  removedGitlinks: string[];
}

export interface CommitAdditions {
  sha: string;
  message: string;
  files: { path: string; added: string }[];
}

export interface ReposWithOwnWork {
  submodules: string[];
  ignored: string[];
}

export class WorktreeManager {
  /** hookTimeoutMs bounds commands in task worktrees; landing in the user's checkout is only warned about after landWarningMs. */
  constructor(
    private readonly hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS,
    private readonly landWarningMs = DEFAULT_LAND_WARNING_MS
  ) {}

  private runInWorktree(args: string[], worktreePath: string): Promise<void> {
    return runGitWithTimeout(args, worktreePath, this.hookTimeoutMs);
  }

  /** Paths go through stdin, literally: long lists exceed the Windows command line and names may hold glob characters. */
  private async runOnPaths(args: string[], paths: string[], worktreePath: string): Promise<void> {
    if (paths.length === 0) return;
    await runGitWithTimeout(["--literal-pathspecs", ...args, "--pathspec-from-file=-", "--pathspec-file-nul"],
      worktreePath, this.hookTimeoutMs, paths.join("\0"));
  }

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

  async listLocalBranches(repoPath: string): Promise<string[]> {
    const refs = await runGit(["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], repoPath);
    return refs.split(/\r?\n/).filter((name) => name && !name.startsWith(TASK_BRANCH_PREFIX));
  }

  async detectDefaultBranch(repoPath: string): Promise<string> {
    try {
      // Not --short: it prints "heads/main" when a tag has the same name.
      return (await runGit(["symbolic-ref", "HEAD"], repoPath)).trim().replace(/^refs\/heads\//, "") || "main";
    } catch {
      return "main";
    }
  }

  /** Undoes what `symbolic-ref --short` printed for a branch that shares its name with a tag, e.g. "heads/main". */
  async repairBranchName(repoPath: string, branch: string): Promise<string> {
    const name = branch.replace(/^heads\//, "");
    const wrong = name !== branch && !(await this.refExists(repoPath, `refs/heads/${branch}`));
    return wrong && (await this.refExists(repoPath, `refs/heads/${name}`)) ? name : branch;
  }

  async isDirty(repoPath: string): Promise<boolean> {
    const out = await runGit(["status", "--porcelain"], repoPath);
    return out.trim().length > 0;
  }

  /** Check for uncommitted changes and report their paths from the same Git snapshot. */
  async dirtyError(repoPath: string): Promise<Error | null> {
    const files = splitNul(await runGit(["status", "--porcelain", "-z", "--no-renames"], repoPath)).map((entry) => entry.slice(3));
    if (!files.length) return null;
    return Object.assign(new Error("Repository has uncommitted changes (dirty working tree). Commit or stash first."),
      { code: "REPO_DIRTY", files, fileCount: files.length });
  }

  /** Whether the worktree's branch holds commits that the base branch does not. */
  async hasNewCommits(worktreePath: string, baseBranch: WorktreeBase): Promise<boolean> {
    if (typeof baseBranch !== "string" && baseBranch.upstream) {
      const upstream = await this.branchHead(worktreePath, baseBranch.upstream, "origin");
      const exclude = [`^${baseRef(baseBranch)}`, ...(upstream ? [`^${upstream}`] : [])];
      return (await runGit(["rev-list", "--count", "--no-merges", "HEAD", ...exclude], worktreePath)).trim() !== "0";
    }
    const base = await this.resolveDiffBase(worktreePath, baseBranch);
    return (await runGit(["rev-list", "--count", `${base}..HEAD`], worktreePath)).trim() !== "0";
  }

  async createWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
    if (!SAFE_ID_RE.test(input.taskId)) {
      throw new Error(`Invalid taskId for worktree: ${input.taskId}`);
    }
    const dirty = input.allowDirty ? null : await this.dirtyError(input.repoPath);
    if (dirty) throw dirty;

    const resolvedRoot = path.resolve(input.worktreeRoot);
    const worktreePath = path.resolve(resolvedRoot, input.taskId);
    if (path.dirname(worktreePath) !== resolvedRoot) {
      throw new Error("Worktree path escapes worktreeRoot");
    }

    fs.mkdirSync(resolvedRoot, { recursive: true });
    const branchName = `${TASK_BRANCH_PREFIX}${input.taskId}`;
    // An earlier start that crashed, or a worktree deleted by hand, leaves these behind. Without force: git refuses if there are edits.
    if (fs.existsSync(path.join(worktreePath, ".git")) || (await this.refExists(input.repoPath, `refs/heads/${branchName}`))) {
      await this.removeWorktree(input.repoPath, worktreePath, branchName, false);
    }
    const baseRef = `refs/heads/${input.baseBranch}`;
    const base = (await this.refExists(input.repoPath, baseRef)) ? baseRef : input.baseBranch;
    await runGit(["worktree", "add", "-b", branchName, "--", worktreePath, base], input.repoPath);
    return { worktreePath, branchName };
  }

  /**
   * A throwaway checkout of one commit, on no branch, with the submodules the worktree it is made from has.
   * git refuses a dir that is not empty, so nothing is ever replaced.
   */
  async addCheckout(worktreePath: string, dir: string, commit: string): Promise<void> {
    await this.runInWorktree(["worktree", "add", "--quiet", "--detach", "--", dir, commit], worktreePath);
    await this.addSubmodules(worktreePath, dir, dir, commit);
  }

  /**
   * Clones from the copies on disk, which are only read: no network, and no write to any settings of theirs.
   * A submodule that is already there, e.g. through a post-checkout hook, is kept when it is exactly the pinned commit.
   */
  private async addSubmodules(source: string, target: string, checkout: string, commit: string): Promise<void> {
    for (const { rel, sha } of await this.listSubmodules(target, commit)) {
      const from = path.join(source, rel);
      if (!fs.existsSync(path.join(from, ".git"))) continue;
      const to = path.join(target, rel);
      try {
        if (!fs.existsSync(path.join(to, ".git"))) {
          await this.runInWorktree(["clone", "--quiet", "--shared", "--no-checkout", "--", from, to], checkout);
          await this.runInWorktree(["-C", to, "checkout", "--quiet", "--detach", sha], checkout);
        } else if ((await runGit(["rev-parse", "HEAD"], to)).trim() !== sha) {
          throw new Error(`${to} already holds another commit than ${sha}.`);
        } else if (await runGit(["status", "--porcelain", "--untracked-files=no"], to)) {
          // The checks must not pass on edits that are not pushed.
          throw new Error(`${to} already holds uncommitted changes.`);
        }
      } catch (err: unknown) {
        throw new Error(`The submodule ${rel} could not be set up from ${from}. Run "git submodule update --init" there.\n` +
          (err as Error).message);
      }
      await this.addSubmodules(from, to, checkout, sha);
    }
  }

  /** The submodules .gitmodules names in the commit. Listing all of its files may exceed the output limit. */
  private async listSubmodules(repoDir: string, commit: string): Promise<{ rel: string; sha: string }[]> {
    if (!(await this.refExists(repoDir, `${commit}:.gitmodules`))) return [];
    const paths = splitNul(await runGit(["config", "--blob", `${commit}:.gitmodules`, "--list", "-z"], repoDir))
      .flatMap((entry) => /^submodule\..*\.path\n(.+?)\/*$/.exec(entry)?.[1] ?? []);
    const found: { rel: string; sha: string }[] = [];
    // In parts, as a command line is short on Windows.
    for (let i = 0; i < paths.length; i += 100) {
      for (const entry of splitNul(await runGit(["ls-tree", "-z", "--full-tree", commit, "--", ...paths.slice(i, i + 100)], repoDir))) {
        const tab = entry.indexOf("\t");
        const [mode, , sha = ""] = entry.slice(0, tab).split(" ");
        if (mode === GITLINK_MODE) found.push({ rel: entry.slice(tab + 1), sha });
      }
    }
    return found;
  }

  /** Deletes such a checkout with all that is in it. Links go first, so that nothing they lead to is deleted. */
  async removeCheckout(dir: string): Promise<void> {
    await new WorktreeBootstrapManager().cleanup({ worktreePath: dir, config: null, allLinks: true });
    await removeFolder(dir);
  }

  /** For a branch made from a snapshot commit: steps back to its parent and keeps the files as uncommitted changes. */
  async unstageSnapshot(worktreePath: string): Promise<void> {
    await this.runInWorktree(["reset", "--mixed", "--quiet", "HEAD^"], worktreePath);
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

  async listDiffFilePairs(
    worktreePath: string, baseline: WorktreeBase
  ): Promise<Array<{ oldPath: string; path: string }>> {
    const base = await this.resolveDiffBase(worktreePath, baseline);
    const tokens = splitNul(await runGit(["diff", "--name-status", "-z", base, "--"], worktreePath));
    const pairs: Array<{ oldPath: string; path: string }> = [];
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++] ?? "";
      if (!status) continue;
      if (status.startsWith("R") || status.startsWith("C")) {
        const oldPath = tokens[i++] ?? "";
        const newPath = tokens[i++] ?? "";
        if (newPath) pairs.push({ oldPath: oldPath || newPath, path: newPath });
      } else {
        const filePath = tokens[i++] ?? "";
        if (filePath) pairs.push({ oldPath: filePath, path: filePath });
      }
    }
    for (const rel of await this.listUntracked(worktreePath)) {
      pairs.push({ oldPath: rel, path: rel });
    }
    return pairs;
  }

  async readDiffFileContents(
    worktreePath: string, baseline: WorktreeBase, relPath: string, oldRelPath?: string,
    opts?: { isProtected?: (relPath: string) => boolean }
  ): Promise<{ oldContents: string; newContents: string }> {
    const current = diffPath(relPath);
    const previous = oldRelPath === undefined ? current : diffPath(oldRelPath);
    if (opts?.isProtected?.(previous)) throw forbiddenFile();
    const newContents = await readCurrentFile(worktreePath, current, opts?.isProtected);
    const base = await this.resolveDiffBase(worktreePath, baseline);
    const oldContents = await readBaseFile(worktreePath, base, previous);
    return { oldContents, newContents };
  }

  private async resolveDiffBase(worktreePath: string, baseline?: WorktreeBase): Promise<string> {
    if (await this.mergeInProgress(worktreePath)) return "MERGE_HEAD";
    if (!baseline) return "HEAD";
    const ref = baseRef(baseline);
    if (typeof baseline === "string") return (await runGit(["merge-base", "HEAD", ref], worktreePath)).trim();
    if (!baseline.upstream) return ref;
    // The tree of "commit plus the upstream commits the branch has merged", so those are not the task's changes.
    // No such ref, a conflict or an old git: the commit itself.
    try {
      const merged = (await runGit(["merge-base", "HEAD", `refs/remotes/origin/${baseline.upstream}`], worktreePath)).trim();
      return (await runGit([...await inertMergeOptions(worktreePath), "merge-tree", "--write-tree", ref, merged], worktreePath)).split("\n")[0]!.trim();
    } catch {
      return ref;
    }
  }

  /** Changes of the task itself: commits the worker made count, commits that came from the base branch do not. */
  async getDiff(worktreePath: string, baseline?: WorktreeBase): Promise<string> {
    const base = await this.resolveDiffBase(worktreePath, baseline);
    const trackedDiff = await runGit([
      "-c", "core.quotePath=false", "-c", "diff.suppressBlankEmpty=false",
      "diff", "--src-prefix=a/", "--dst-prefix=b/", base, "--"
    ], worktreePath);
    const untrackedList = await this.listUntracked(worktreePath);
    if (untrackedList.length === 0) return trackedDiff;
    const untrackedDiffs = untrackedList.map((f) => this.formatUntrackedFileDiff(worktreePath, f)).join("\n");
    return trackedDiff ? `${trackedDiff}\n${untrackedDiffs}` : untrackedDiffs;
  }

  private async listUntracked(worktreePath: string): Promise<string[]> {
    return (await this.listOthers(worktreePath)).filter((rel) => {
      try {
        return linkOn(worktreePath, rel) === null;
      } catch {
        return false;
      }
    });
  }

  private async listOthers(worktreePath: string): Promise<string[]> {
    return splitNul(await runGit(["ls-files", "--others", "--exclude-standard", "-z"], worktreePath));
  }

  /** Symbolic links and junctions that are neither committed nor ignored. commitAll leaves them out. */
  async listUntrackedLinks(worktreePath: string): Promise<string[]> {
    const links = (await this.listOthers(worktreePath)).map((rel) => linkOn(worktreePath, rel));
    return [...new Set(links.filter((link) => link !== null))];
  }

  private async refExists(repoPath: string, ref: string): Promise<boolean> {
    try {
      await runGit(["rev-parse", "--verify", "--quiet", ref], repoPath);
      return true;
    } catch {
      return false;
    }
  }

  /** The commit the branch points at, or null when there is no such branch. Rejects when git cannot tell. */
  async branchHead(repoPath: string, branchName: string, remote?: "origin"): Promise<string | null> {
    const namespace = remote ? `refs/remotes/${remote}` : "refs/heads";
    return (await runGit(["for-each-ref", "--format=%(objectname)", `${namespace}/${branchName}`], repoPath)).trim() || null;
  }

  private mergeInProgress(worktreePath: string): Promise<boolean> {
    return this.refExists(worktreePath, "MERGE_HEAD");
  }

  private async listStaged(worktreePath: string): Promise<string[]> {
    return splitNul(await runGit(["diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD"], worktreePath));
  }

  /** Changes git sees that are not committed. After commitAll these are the excluded paths. */
  async listUncommitted(worktreePath: string): Promise<string[]> {
    const tracked = await runGit(["diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z", "HEAD"], worktreePath);
    return [...splitNul(tracked), ...(await this.listUntracked(worktreePath))];
  }

  /** Ignored files. A directory that is ignored as a whole is one entry ending in "/". */
  async listIgnored(worktreePath: string): Promise<string[]> {
    const out = await runGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], worktreePath);
    return splitNul(out).filter((rel) => !isLink(path.join(worktreePath, rel.replace(/\/$/, ""))));
  }

  /** Submodules and ignored repositories in the worktree with changes or commits that exist nowhere else. */
  async listReposWithOwnWork(worktreePath: string, ignored: string[], skip: (rel: string) => boolean): Promise<ReposWithOwnWork> {
    const found: ReposWithOwnWork = { submodules: [], ignored: [] };
    const visit = async (rel: string, walk: boolean): Promise<void> => {
      if (skip(rel) || PACKAGE_DIRS.has(path.posix.basename(rel))) return;
      const dir = path.join(worktreePath, rel);
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
        throw err;
      });
      if (entries.some((entry) => entry.name === ".git")) {
        if (await this.holdsOwnWork(dir)) (walk ? found.ignored : found.submodules).push(rel);
      } else if (walk) {
        for (const entry of entries) if (entry.isDirectory()) await visit(`${rel}/${entry.name}`, true);
      }
    };
    for (const entry of splitNul(await runGit(["ls-files", "--stage", "-z"], worktreePath))) {
      if (entry.startsWith(GITLINK_MODE)) await visit(entry.slice(entry.indexOf("\t") + 1), false);
    }
    for (const rel of ignored) if (rel.endsWith("/")) await visit(rel.slice(0, -1), true);
    return found;
  }

  private async holdsOwnWork(repoDir: string): Promise<boolean> {
    try {
      const changes = await runGit(["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], repoDir);
      // The glob is refs/stash, which --branches leaves out and which may not exist.
      const commits = await runGit(["rev-list", "--max-count=1", "HEAD", "--branches", "--glob=refs/stas[h]",
        "--not", "--remotes", ...((await this.onlyCheckedOut(repoDir)) ? ["--tags"] : [])], repoDir);
      return (changes + commits).trim() !== "";
    } catch {
      // Unreadable or without a commit: better reported than deleted.
      return true;
    }
  }

  /** Whether HEAD never moved except by clone and checkout. Otherwise a tag may be a local one on commits that exist nowhere else. */
  private async onlyCheckedOut(repoDir: string): Promise<boolean> {
    const entries = (await runGit(["log", "--walk-reflogs", "--format=%gs", "HEAD"], repoDir)).split("\n").slice(0, -1);
    return entries.length > 0 && entries.every((entry) => /^(?:clone|checkout):/.test(entry));
  }

  /** Commits the worktree and concludes a merge in progress. Returns false when there was nothing to commit. */
  async commitAll(worktreePath: string, message: string, exclude: (rel: string) => boolean): Promise<boolean> {
    const merging = await this.dropInterruptedMerge(worktreePath);
    const untracked = (await this.listUntracked(worktreePath)).filter((rel) => !exclude(rel));
    // git lists a nested repository as one directory and would commit only a link to it, losing its contents.
    const nested = untracked.filter((rel) => rel.endsWith("/"));
    if (nested.length > 0) throw contentError(`The worktree contains nested git repositories, which cannot be merged:\n${nested.join("\n")}`);
    await this.runInWorktree(["add", "--update"], worktreePath);
    await this.runOnPaths(["add"], untracked, worktreePath);
    // During a merge an excluded path takes the incoming version; HEAD's would revert the other branch.
    await this.runOnPaths(["reset", "--quiet", merging ? "MERGE_HEAD" : "HEAD"],
      (await this.listStaged(worktreePath)).filter(exclude), worktreePath);

    const staged = await this.listStaged(worktreePath);
    const unresolved = merging ? await this.findNewMarkers(worktreePath, staged, ["HEAD", "MERGE_HEAD"]) : [];
    if (unresolved.length > 0) throw contentError(`Files still contain conflict markers:\n${unresolved.join("\n")}`);
    if (staged.length === 0 && !merging) return false;
    await this.runInWorktree(["commit", "--quiet", "-m", message], worktreePath);
    return true;
  }

  /** Files with marker lines that none of the revisions has: a file may hold such lines on purpose, e.g. documentation. */
  private async findNewMarkers(worktreePath: string, files: string[], revisions: string[], only?: string): Promise<string[]> {
    const found: string[] = [];
    for (const rel of files) {
      const file = path.join(worktreePath, rel);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const markers = (fs.readFileSync(file, "utf8").match(CONFLICT_MARKER_RE) ?? []).filter((line) => !only || line === only);
      if (markers.length === 0) continue;
      const known = new Set<string>();
      for (const revision of revisions) {
        // Fails when the revision does not have the file.
        const text = await runGit(["show", `${revision}:${rel}`], worktreePath).catch(() => "");
        for (const line of text.match(CONFLICT_MARKER_RE) ?? []) known.add(line);
      }
      if (markers.some((line) => !known.has(line))) found.push(rel);
    }
    return found;
  }

  /** A pinned PR commit can serve as the baseline for the same checks as a local branch. */
  private async branchOrCommit(repoPath: string, branch: string): Promise<string> {
    const ref = `refs/heads/${branch}`;
    if (!/^[0-9a-f]{40}$/.test(branch) || await this.refExists(repoPath, ref)) return ref;
    return branch;
  }

  /** Of the changed files, those committed with conflict markers from a merge. */
  async findCommittedConflicts(worktreePath: string, branch: string, files: string[]): Promise<string[]> {
    const mainRef = await this.branchOrCommit(worktreePath, branch);
    // The label of our own merge, in case an agent dropped the merge but kept the files.
    const found = new Set(await this.findNewMarkers(worktreePath, files, [mainRef], `>>>>>>> ${mainRef}`));
    const merges = (await runGit(["rev-list", "--merges", "--parents", `${mainRef}..HEAD`], worktreePath)).trim();
    for (const line of merges ? merges.split("\n") : []) {
      const [merge, ...parents] = line.split(" ");
      // With -c only files that differ from every parent, which a resolved or unresolved conflict does.
      const touched = splitNul(await runGit(["diff-tree", "-c", "-r", "--name-only", "--no-commit-id", "-z", merge!], worktreePath));
      for (const file of await this.findNewMarkers(worktreePath, touched, parents)) found.add(file);
    }
    return [...found];
  }

  /** Exists while mergeBase runs, so after a crash its merge can be told from one an agent resolved. */
  private async mergeBaseFile(worktreePath: string): Promise<string> {
    return path.resolve(worktreePath, (await runGit(["rev-parse", "--git-path", "acp-merge-base"], worktreePath)).trim());
  }

  /** Merges the branch into the worktree. A conflict is reported and the merge undone. */
  async mergeBase(worktreePath: string, branch: WorktreeBase): Promise<MergeBaseResult> {
    const file = await this.mergeBaseFile(worktreePath);
    fs.writeFileSync(file, "");
    const conflicts = await this.merge(worktreePath, branch);
    if (conflicts.length > 0) {
      await this.undoMerge(worktreePath);
      return { ok: false, conflicts };
    }
    fs.rmSync(file, { force: true });
    return { ok: true };
  }

  /** Merges the branch into the worktree. Conflict markers stay in place; returns the conflicting files. */
  async startConflictMerge(worktreePath: string, branch: WorktreeBase): Promise<string[]> {
    // From here on the merge is the agent's, also one that mergeBase could not undo.
    fs.rmSync(await this.mergeBaseFile(worktreePath), { force: true });
    return this.merge(worktreePath, branch);
  }

  private async merge(worktreePath: string, branch: WorktreeBase): Promise<string[]> {
    const clean = !(await this.mergeInProgress(worktreePath)) && (await this.listStaged(worktreePath)).length === 0;
    try {
      await this.runInWorktree([...MERGE, "--ff", baseRef(branch)], worktreePath);
      return [];
    } catch (err: unknown) {
      const conflicts = await this.listUnmerged(worktreePath);
      if (conflicts.length > 0) return conflicts;
      // A failed or killed hook leaves the merge result staged, which the next commit would take for the task's work.
      // Anything staged before is somebody's work, so then nothing is undone.
      if (clean) {
        await this.undoMerge(worktreePath).catch((undoErr: Error) => {
          (err as Error).message += `\nThe half-finished merge could not be undone:\n${undoErr.message}`;
        });
      }
      throw err;
    }
  }

  private async listUnmerged(worktreePath: string): Promise<string[]> {
    return splitNul(await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], worktreePath));
  }

  /**
   * After a crash. Undoes a merge of mergeBase, and any other that still has conflict markers.
   * Without them it may be an agent's finished resolution, so it stays for the next commitAll.
   */
  async abortUnresolvedMerge(worktreePath: string): Promise<void> {
    if ((await this.hasInterruptedConflict(worktreePath)) ||
      (await this.findNewMarkers(worktreePath, await this.listUnmerged(worktreePath), ["HEAD", "MERGE_HEAD"])).length > 0) {
      await this.undoMerge(worktreePath);
    }
  }

  /** For when abortUnresolvedMerge failed: committing would conclude mergeBase's conflict unseen. Returns whether another merge is in progress. */
  private async dropInterruptedMerge(worktreePath: string): Promise<boolean> {
    if (await this.hasInterruptedConflict(worktreePath)) await this.undoMerge(worktreePath);
    return this.mergeInProgress(worktreePath);
  }

  /** Whether a conflict of mergeBase is still open. Without unmerged entries somebody resolved it, so a leftover marker file is dropped. */
  private async hasInterruptedConflict(worktreePath: string): Promise<boolean> {
    const file = await this.mergeBaseFile(worktreePath);
    if (!fs.existsSync(file)) return false;
    if ((await this.listUnmerged(worktreePath)).length > 0) return true;
    fs.rmSync(file, { force: true });
    return false;
  }

  /** What `merge --abort` does, but also works before git has written MERGE_HEAD. Keeps unstaged edits. */
  private async undoMerge(worktreePath: string): Promise<void> {
    await this.runInWorktree(["reset", "--merge"], worktreePath);
    fs.rmSync(await this.mergeBaseFile(worktreePath), { force: true });
  }

  /** The branch the folder has checked out, or null when HEAD is detached. */
  async currentBranch(worktreePath: string): Promise<string | null> {
    const ref = await runGit(["symbolic-ref", "--quiet", "HEAD"], worktreePath).catch(() => "");
    return ref.trim().replace(/^refs\/heads\//, "") || null;
  }

  async fetchPullRequestHead(repoPath: string, number: number, headOid: string): Promise<void> {
    const changed = () => Object.assign(new Error("The pull request changed. Look at it again."), { code: "CONFLICT" });
    if (!Number.isSafeInteger(number) || number < 1 || !/^[0-9a-f]{40}$/.test(headOid)) throw changed();
    await runRemoteGit(["fetch", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin",
      `+refs/pull/${number}/head:refs/quiver/pull/${number}/head`], repoPath, 120_000);
    await runGit(["cat-file", "-e", `${headOid}^{commit}`], repoPath).catch(() => { throw changed(); });
  }

  /** Brings origin/<branch> up to date; nothing of the user's own branches moves. */
  async fetchBranch(repoPath: string, branch: string): Promise<string> {
    const ref = `refs/remotes/origin/${branch}`;
    await runRemoteGit(["fetch", "--no-tags", "--no-recurse-submodules", "origin",
      `+refs/heads/${branch}:${ref}`], repoPath, 120_000);
    return (await runGit(["rev-parse", "--verify", ref], repoPath)).trim();
  }

  /** Commits of head that base does not have. */
  async commitsAhead(repoPath: string, base: string, head: string): Promise<string[]> {
    return (await runGit(["rev-list", "--end-of-options", `${base}..${head}`], repoPath)).split("\n").filter(Boolean);
  }

  /** Every path a commit of base..head touches, also one that a later commit takes back. */
  async pathsInCommits(repoPath: string, base: string, head: string): Promise<string[]> {
    const out = await runGit(["log", "-z", "--name-only", "--no-renames", "--diff-merges=c", "--no-show-signature", "--format=",
      "--end-of-options", `${base}..${head}`], repoPath);
    // git may put an empty line before the first path of a commit.
    return [...new Set(splitNul(out).map((rel) => rel.replace(/^\n+/, "")).filter(Boolean))];
  }

  /** What each commit of base..head brings with it: its message and, per file, the lines it adds. */
  async commitAdditions(repoPath: string, base: string, head: string): Promise<CommitAdditions[]> {
    const commits: CommitAdditions[] = [];
    for (const sha of await this.commitsAhead(repoPath, base, head)) {
      const message = await runGit(["log", "-1", "--no-show-signature", "--format=%B", "--end-of-options", sha], repoPath);
      // A merge only adds what differs from all its parents; the rest comes from commits that are listed or on GitHub.
      const patch = await runGit(["-c", "core.quotePath=false", "show", "--format=", "--no-show-signature", "--diff-merges=c",
        "--unified=0", "--text", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/",
        "--end-of-options", sha], repoPath, 100 * 1024 * 1024);
      const files: CommitAdditions["files"] = [];
      let file: CommitAdditions["files"][number] | undefined;
      // One column per parent; 0 while still in the header of a file.
      let columns = 0;
      for (const line of patch.split("\n")) {
        if (line.startsWith("diff ")) columns = 0;
        else if (line.startsWith("@@")) columns = line.indexOf(" ") - 1;
        // git quotes a name with a quote, backslash or control character; the escapes are left in, the path is only shown.
        else if (columns === 0 && /^\+\+\+ "?b\//.test(line)) files.push(file = { path: line.replace(/^\+\+\+ "?b\/|"?\t?$/g, ""), added: "" });
        else if (columns > 0 && line.startsWith("+".repeat(columns))) file!.added += `${line.slice(columns)}\n`;
      }
      commits.push({ sha, message, files });
    }
    return commits;
  }

  /** Every address a push to origin goes to, with git's own rewrites (pushurl, pushInsteadOf) applied. */
  async pushUrls(worktreePath: string): Promise<string[]> {
    return (await runGit(["remote", "get-url", "--push", "--all", "origin"], worktreePath)).split(/\r?\n/).filter(Boolean);
  }

  async remoteBranchHead(worktreePath: string, branch: string): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const output = await runRemoteGit(["ls-remote", "--refs", "origin", ref], worktreePath, 120_000);
    const [commit, name] = output.trim().split("\t");
    return name === ref && commit && GIT_OID_RE.test(commit) ? commit : null;
  }

  /** Sends one commit to origin, with the project's hooks. A lease still requires a fast-forward. */
  async push(worktreePath: string, commit: string, branch: string, timeoutMs = 600_000, expectedHead?: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const lease: string[] = [];
    if (expectedHead !== undefined) {
      const old = baseRef({ commit: expectedHead });
      await runGit(["merge-base", "--is-ancestor", old, commit], worktreePath).catch((err: unknown) => {
        if ((err as { code?: unknown }).code !== 1) throw err;
        throw new Error("The task branch no longer contains the accepted pull request head.");
      });
      lease.push(`--force-with-lease=${ref}:${old}`);
    }
    await runRemoteGit(["push", "--no-follow-tags", "--recurse-submodules=no", ...lease, "origin", `${commit}:${ref}`],
      worktreePath, timeoutMs);
  }

  /** Whether a submodule, nested ones included, holds edits, new files or another commit than the recorded one. */
  async hasChangedSubmodules(worktreePath: string): Promise<boolean> {
    const status = await runGit(["status", "--porcelain=v2", "--ignore-submodules=none", "-z"], worktreePath);
    return splitNul(status).some((entry) => /^[12u] \S+ S/.test(entry));
  }

  async treeOf(worktreePath: string, commit: string): Promise<string> {
    return (await runGit(["rev-parse", `${commit}^{tree}`], worktreePath)).trim();
  }

  async headCommit(worktreePath: string): Promise<string> {
    return (await runGit(["rev-parse", "HEAD"], worktreePath)).trim();
  }

  /** Files that landing the worktree's HEAD would change on the branch, plus those only its commits touch. */
  async listChangedFiles(worktreePath: string, branch: string): Promise<ChangedFiles> {
    const raw = ["--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z"];
    const ref = await this.branchOrCommit(worktreePath, branch);
    const net = await runGit(["diff", ...raw, `${ref}...HEAD`], worktreePath);
    const history = await runGit(["log", "-c", "--format=", ...raw, `${ref}..HEAD`], worktreePath);
    const files = new Set<string>();
    const gitlinks = new Set<string>();
    const removedGitlinks: string[] = [];
    const netFields = splitNul(net);
    // Pairs of ":<old mode> <new mode> <old id> <new id> <status>" and path; a merge has one colon, old mode and old id per parent.
    const fields = [...netFields, ...splitNul(history)];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [meta, file] = [fields[i]!, fields[i + 1]!];
      files.add(file);
      const parts = meta.split(" ");
      if (parts[meta.lastIndexOf(":") + 1] === GITLINK_MODE) {
        // A commit that restores the branch's own link loses nothing.
        const known = await runGit(["ls-tree", "-z", "--full-tree", ref, "--", file], worktreePath);
        if (!known.startsWith(`${GITLINK_MODE} commit ${parts.at(-2)}\t`)) gitlinks.add(file);
      }
      else if (i < netFields.length && meta.startsWith(`:${GITLINK_MODE}`)) removedGitlinks.push(file);
    }
    return { files: [...files], gitlinks: [...gitlinks], removedGitlinks };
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
  async land(
    repoPath: string,
    mainBranch: string,
    branchName: string,
    onWarning: (message: string) => void = (message) => console.warn(`[acp-core] ${message}`)
  ): Promise<void> {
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
      const warning = setTimeout(() => onWarning(`Landing on ${mainBranch} in ${repoPath} still runs after ` +
        `${this.landWarningMs / 1000}s, probably in a git hook such as post-merge. The merge queue waits; git is not killed.`), this.landWarningMs);
      try {
        await runGit([...MERGE, "--ff-only", "--no-squash", "--no-overwrite-ignore", next], repoPath);
      } finally {
        clearTimeout(warning);
      }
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

  /**
   * Rejects with code UNLANDED when removing the worktree and its branch would lose commits, unless the user chose to
   * discard them. Returns what of them exists.
   */
  async assertRemovable(repoPath: string, worktreePath: string, branchName?: string, discardCommits = false): Promise<{ present: boolean; branch: string | null }> {
    const present = isWorktree(worktreePath);
    const branch = branchName && (await this.refExists(repoPath, `refs/heads/${branchName}`)) ? branchName : null;
    const tips = [...(present ? [await this.headCommit(worktreePath)] : []), ...(branch ? [`refs/heads/${branch}`] : [])];
    if (!discardCommits && tips.length > 0) {
      const lone = await runGit(["rev-list", "--max-count=1", ...tips, "--not",
        ...(branch ? [`--exclude=${branch}`] : []), "--branches", "--remotes", "--tags"], repoPath);
      if (lone.trim()) {
        throw Object.assign(new Error(`${branchName ?? worktreePath} has commits that are on no other branch, so it was not deleted. ` +
          `Merge or push them, or remove the worktree ${worktreePath} and the branch yourself.`), { code: "UNLANDED" });
      }
    }
    return { present, branch };
  }

  /** Refuses as assertRemovable does, before anything is removed. Works if the directory is already gone. */
  async removeWorktree(repoPath: string, worktreePath: string, branchName?: string, force = true, discardCommits = false): Promise<void> {
    const { present, branch } = await this.assertRemovable(repoPath, worktreePath, branchName, discardCommits);
    if (present) {
      try {
        await runGit(["worktree", "remove", ...(force ? ["--force"] : []), "--", worktreePath], repoPath);
      } catch (err: unknown) {
        // git forgets the worktree even when deleting the folder failed; then only the folder is left to remove.
        if (isWorktree(worktreePath)) throw err;
        await removeFolder(worktreePath);
      }
    }
    await this.pruneWorktrees(repoPath);
    if (branch) {
      try {
        await runGit(["branch", "-D", "--", branch], repoPath);
      } catch (err: unknown) {
        // The user is told the commits are deleted, so only a branch that is gone anyway may be ignored.
        if (discardCommits && (await runGit(["for-each-ref", `refs/heads/${branch}`], repoPath)).trim()) throw err;
      }
    }
  }

  /** Whether git was told to keep this worktree (git worktree lock). */
  async isLocked(worktreePath: string): Promise<boolean> {
    if (!isWorktree(worktreePath)) return false;
    const gitDir = (await runGit(["rev-parse", "--absolute-git-dir"], worktreePath)).trim();
    return fs.existsSync(path.join(gitDir, "locked"));
  }

  async pruneWorktrees(repoPath: string): Promise<void> {
    await runGit(["worktree", "prune"], repoPath);
  }
}
