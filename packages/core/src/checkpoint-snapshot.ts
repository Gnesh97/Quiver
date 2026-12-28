import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv, ProcessError, runProcess } from "./process-tree.js";

const REF_NAMESPACE = "refs/acp/checkpoints/";
const GITLINK_MODE = "160000";
// Fixed: the user may have no git identity, and a checkpoint is not their commit.
const IDENTITY = {
  GIT_AUTHOR_NAME: "ACP",
  GIT_AUTHOR_EMAIL: "acp@localhost",
  GIT_COMMITTER_NAME: "ACP",
  GIT_COMMITTER_EMAIL: "acp@localhost"
};

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Not execFile: its timeout would end only git, and on Windows a hanging filter below it would keep running and hold
 * the pipes. deadline is a point in time, shared by all git calls of one operation.
 */
function runGit(args: string[], cwd: string,
  opts: { stdin?: string; env?: Record<string, string>; deadline?: number } = {}): Promise<string> {
  const timeoutMs = opts.deadline === undefined ? DEFAULT_TIMEOUT_MS : Math.max(1, opts.deadline - Date.now());
  // The file list of a large repository is longer than the default limit.
  return runProcess("git", args, { cwd, env: childEnv(opts.env), stdin: opts.stdin, timeoutMs, maxOutputChars: 256 * 1024 * 1024 }).then(
    ({ stdout }) => stdout,
    (err: unknown) => {
      if (err instanceof ProcessError && err.reason === "timeout") {
        throw new Error(`git ${args.join(" ")} timed out`, { cause: err });
      }
      throw err;
    }
  );
}

/**
 * On Windows a virus scanner, or a filter that outlived git, may hold the folder for a while; rmSync's own retries do
 * not cover that EPERM. Never throws: that would replace the snapshot's result or error.
 */
async function removeTemp(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY")) {
        console.error("[acp-core] could not remove a snapshot's temporary folder:", err);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

const FILES_PER_TURN = 200;

/**
 * Keeps the daemon answering while thousands of files are looked at, which is synchronous work, and holds it to the
 * same time limit as the git calls.
 */
async function filterInTurns<T>(items: T[], deadline: number, keep: (item: T) => boolean): Promise<T[]> {
  const kept: T[] = [];
  for (const [index, item] of items.entries()) {
    if (index % FILES_PER_TURN === FILES_PER_TURN - 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (Date.now() > deadline) throw new Error("Reading the files of the work folder timed out");
    }
    if (keep(item)) kept.push(item);
  }
  return kept;
}

const splitNul = (out: string): string[] => out.split("\0").filter(Boolean);
const joinNul = (paths: string[]): string => paths.map((p) => `${p}\0`).join("");

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    // Anything else, such as a denied access, must not pass for a deleted file.
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

/** Whether any part of the path is a symbolic link or junction. Git for Windows enumerates files below a junction. */
function throughLink(root: string, rel: string, seen: Map<string, boolean>): boolean {
  const parts = rel.replace(/\/$/, "").split("/");
  return parts.some((_, i) => {
    const at = parts.slice(0, i + 1).join("/");
    // Every file of a folder asks about the same folders.
    let link = seen.get(at);
    if (link === undefined) seen.set(at, link = lstat(path.join(root, at))?.isSymbolicLink() ?? false);
    return link;
  });
}

function assertCheckpointRef(ref: string): void {
  // for-each-ref would take these for a pattern.
  if (!ref.startsWith(REF_NAMESPACE) || /[*?[\\\s]|\.\./.test(ref)) {
    throw new Error(`Not a checkpoint ref under ${REF_NAMESPACE}: ${ref}`);
  }
}

/**
 * Commits the work folder's current files to refName, without touching its index, HEAD or files.
 * Links, nested repositories and excluded paths are never read; those HEAD already has stay as HEAD has them.
 */
export async function captureWorktreeSnapshot(
  worktreePath: string,
  refName: string,
  exclude: (relPath: string) => boolean,
  opts: { timeoutMs?: number } = {}
): Promise<{ commitSha: string; treeSha: string }> {
  assertCheckpointRef(refName);
  return snapshot(worktreePath, refName, exclude, opts);
}

/** The tree a snapshot of the work folder would have, without keeping a commit or a ref of it. */
export async function worktreeTree(worktreePath: string, exclude: (relPath: string) => boolean): Promise<string> {
  return (await snapshot(worktreePath, null, exclude, {})).treeSha;
}

async function snapshot(
  worktreePath: string,
  refName: string | null,
  exclude: (relPath: string) => boolean,
  opts: { timeoutMs?: number }
): Promise<{ commitSha: string; treeSha: string }> {
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const git = (args: string[], extra: { stdin?: string; env?: Record<string, string> } = {}) =>
    runGit(args, worktreePath, { ...extra, deadline });
  const head = (await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();

  const skipWorktree = new Set<string>();
  const listed = new Set<string>();
  // "-t" marks files that a sparse checkout leaves off the disk with "S".
  for (const line of splitNul(await git(["ls-files", "-t", "-z"]))) {
    const rel = line.slice(2);
    listed.add(rel);
    if (line.startsWith("S ")) skipWorktree.add(rel);
  }
  for (const rel of splitNul(await git(["ls-files", "--others", "--exclude-standard", "-z"]))) {
    listed.add(rel);
  }

  const links = new Map<string, boolean>();
  const included = await filterInTurns([...listed], deadline, (rel) => {
    // A trailing slash is how git lists a nested repository.
    if (rel.endsWith("/") || skipWorktree.has(rel) || exclude(rel) || throughLink(worktreePath, rel, links)) return false;
    const stat = lstat(path.join(worktreePath, rel));
    return stat?.isFile() ?? false;
  });

  // The index starts as HEAD, so what is left alone below stays as committed, and git keeps the
  // executable bits, links and line endings that it cannot tell from the files on Windows.
  const adding = new Set(included);
  const committed = splitNul(await git(["ls-tree", "-r", "-z", "--full-tree", head]));
  const removed = await filterInTurns(committed, deadline, (line) => {
    const rel = line.slice(line.indexOf("\t") + 1);
    if (adding.has(rel) || skipWorktree.has(rel) || exclude(rel) || throughLink(worktreePath, rel, links)) return false;
    const stat = lstat(path.join(worktreePath, rel));
    // A submodule or nested repository that is still there.
    return !(stat?.isDirectory() && (line.startsWith(GITLINK_MODE) || lstat(path.join(worktreePath, rel, ".git"))));
  });
  const deleted = removed.map((line) => line.slice(line.indexOf("\t") + 1));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-checkpoint-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    await git(["read-tree", head], { env });
    await git(["update-index", "--force-remove", "-z", "--stdin"], { env, stdin: joinNul(deleted) });
    // safecrlf would refuse files whose line endings do not survive a round trip.
    await git(["-c", "core.safecrlf=false", "update-index", "--add", "--replace", "-z", "--stdin"],
      { env, stdin: joinNul(included) });
    const treeSha = (await git(["write-tree"], { env })).trim();
    if (refName === null) return { commitSha: "", treeSha };
    // A merge that is resolved but not committed yet: without its other side, a conflict check would report it again.
    const merging = await git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).then((out) => out.trim(), () => "");
    const parents = [head, ...(merging ? [merging] : [])].flatMap((parent) => ["-p", parent]);
    const commitSha = (await git(["commit-tree", treeSha, ...parents, "-m", "checkpoint"], { env: IDENTITY })).trim();
    await git(["update-ref", "--no-deref", refName, commitSha]);
    return { commitSha, treeSha };
  } finally {
    await removeTemp(tmp);
  }
}

/** False for anything but the full id of a commit in the repository. */
export async function verifyCommitExists(repoPath: string, commitSha: string): Promise<boolean> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitSha)) return false;
  // Unlike "cat-file -t", this fails only when git itself does, not for a missing object.
  const type = await runGit(["cat-file", "--batch-check=%(objecttype)"], repoPath, { stdin: `${commitSha}\n` });
  return type.trim() === "commit";
}

/** Deletes the ref named refPrefix and those below it: ".../t1" leaves ".../t10" alone. Returns their number. */
export async function deleteCheckpointRefs(repoPath: string, refPrefix: string): Promise<number> {
  const prefix = refPrefix.replace(/\/+$/, "");
  assertCheckpointRef(prefix);
  const refs = (await runGit(["for-each-ref", "--format=%(refname)", prefix], repoPath)).split("\n").filter(Boolean);
  if (refs.length > 0) {
    await runGit(["update-ref", "--no-deref", "--stdin"], repoPath,
      { stdin: refs.map((ref) => `delete ${ref}\n`).join("") });
  }
  return refs.length;
}
