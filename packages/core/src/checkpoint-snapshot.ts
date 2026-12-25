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
function throughLink(root: string, rel: string): boolean {
  const parts = rel.replace(/\/$/, "").split("/");
  return parts.some((_, i) => lstat(path.join(root, ...parts.slice(0, i + 1)))?.isSymbolicLink() ?? false);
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

  const included = [...listed].filter((rel) => {
    // A trailing slash is how git lists a nested repository.
    if (rel.endsWith("/") || skipWorktree.has(rel) || exclude(rel) || throughLink(worktreePath, rel)) return false;
    const stat = lstat(path.join(worktreePath, rel));
    return stat?.isFile() ?? false;
  });

  // The index starts as HEAD, so what is left alone below stays as committed, and git keeps the
  // executable bits, links and line endings that it cannot tell from the files on Windows.
  const adding = new Set(included);
  const deleted = splitNul(await git(["ls-tree", "-r", "-z", "--full-tree", head])).flatMap((line) => {
    const rel = line.slice(line.indexOf("\t") + 1);
    if (adding.has(rel) || skipWorktree.has(rel) || exclude(rel) || throughLink(worktreePath, rel)) return [];
    const stat = lstat(path.join(worktreePath, rel));
    // A submodule or nested repository that is still there.
    const repo = stat?.isDirectory() && (line.startsWith(GITLINK_MODE) || lstat(path.join(worktreePath, rel, ".git")));
    return repo ? [] : [rel];
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-checkpoint-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    await git(["read-tree", head], { env });
    await git(["update-index", "--force-remove", "-z", "--stdin"], { env, stdin: joinNul(deleted) });
    // safecrlf would refuse files whose line endings do not survive a round trip.
    await git(["-c", "core.safecrlf=false", "update-index", "--add", "--replace", "-z", "--stdin"],
      { env, stdin: joinNul(included) });
    const treeSha = (await git(["write-tree"], { env })).trim();
    const commitSha = (await git(["commit-tree", treeSha, "-p", head, "-m", "checkpoint"], { env: IDENTITY })).trim();
    await git(["update-ref", "--no-deref", refName, commitSha]);
    return { commitSha, treeSha };
  } finally {
    // Virus scanners on Windows may hold a new file for a moment.
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
