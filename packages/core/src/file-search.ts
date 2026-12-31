import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FileRefDestination } from "@acp/shared";
import { isAllowedPath } from "./context-compiler.js";
import { resolveExecutable } from "./process-tree.js";

const execFileAsync = promisify(execFile);

export interface RepoFileRefs {
  refs: string[];
  outside: string[];
  refused: { path: string; reason: "private" | "folder_outside" | "missing" }[];
}

export async function repoFileRefs(
  root: string, paths: string[], denyPaths: string[], baseBranch: string, destination: FileRefDestination = "worker"
): Promise<RepoFileRefs> {
  const realRoot = fs.realpathSync.native(root);
  const result: RepoFileRefs = { refs: [], outside: [], refused: [] };
  let checkoutPaths: Set<string> | undefined;
  for (const input of paths) {
    let target: string;
    let stat: fs.Stats;
    try {
      target = fs.realpathSync.native(input);
      stat = fs.statSync(target);
    } catch {
      result.refused.push({ path: input, reason: "missing" });
      continue;
    }

    const relative = path.relative(realRoot, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      if (stat.isDirectory()) result.refused.push({ path: input, reason: "folder_outside" });
      else if (stat.isFile()) result.outside.push(input);
      else result.refused.push({ path: input, reason: "missing" });
      continue;
    }

    const ref = relative.split(path.sep).join("/");
    if (!isAllowedPath(ref, denyPaths)) {
      result.refused.push({ path: input, reason: "private" });
      continue;
    }
    if ((destination === "chat" && stat.isFile()) ||
        (checkoutPaths ??= await checkoutFilePaths(realRoot, baseBranch)).has(ref)) {
      result.refs.push(/\s/.test(ref) ? `@"${ref}"` : `@${ref}`);
    } else if (stat.isDirectory()) result.refused.push({ path: input, reason: "folder_outside" });
    else if (stat.isFile()) result.outside.push(input);
    else result.refused.push({ path: input, reason: "missing" });
  }
  return result;
}

async function gitOutput(root: string, args: string[]): Promise<string> {
  const git = resolveExecutable("git", args, { cwd: root });
  const { stdout } = await execFileAsync(git.command, git.args, {
    cwd: root, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024
  });
  return stdout;
}

async function checkoutFilePaths(root: string, baseBranch: string): Promise<Set<string>> {
  const resolveCommit = async (ref: string): Promise<string> => {
    try {
      return (await gitOutput(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
    } catch (error) {
      if ((error as { code?: number }).code === 1) return "";
      throw error;
    }
  };
  // Match WorktreeManager's preference for the local branch when it shares a name with a tag.
  const commit = await resolveCommit(`refs/heads/${baseBranch}`) || await resolveCommit(baseBranch);
  if (!commit) return new Set();
  const tree = await gitOutput(root, ["ls-tree", "-rtz", "--full-tree", "--name-only", commit]);
  return new Set(tree.split("\0"));
}

export async function listRepoFiles(root: string, denyPaths: string[]): Promise<string[]> {
  const stdout = await gitOutput(root, ["ls-files", "-t", "-z", "--cached", "--others", "--deleted", "--exclude-standard"]);
  const entries = stdout.split("\0");
  // Git reports unstaged deletions as both cached entries and "R" entries.
  const deleted = new Set(entries.filter((entry) => entry.startsWith("R ")).map((entry) => entry.slice(2)));
  const files = new Set(entries.map((entry) => entry.slice(2)));
  return [...files].filter((file) => !deleted.has(file) && isAllowedPath(file, denyPaths));
}

function matchRank(path: string, query: string): number {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name.startsWith(query)) return 0;
  if (name.includes(query)) return 1;
  if (path.includes(query)) return 2;

  let offset = 0;
  for (const letter of query) {
    const index = path.indexOf(letter, offset);
    if (index === -1) return Infinity;
    offset = index + letter.length;
  }
  return 3;
}

export function rankPaths(paths: readonly string[], query: string, limit: number): string[] {
  const needle = query.trim().toLowerCase().replaceAll("\\", "/");
  if (limit <= 0) return [];
  return paths
    .map((path) => {
      const hidden = !needle.includes(".") && (path.startsWith(".") || path.includes("/."));
      return { path, rank: matchRank(path.toLowerCase(), needle) + (hidden ? 4 : 0) };
    })
    .filter(({ rank }) => Number.isFinite(rank))
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length)
    .slice(0, limit)
    .map(({ path }) => path);
}
