import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAllowedPath } from "./context-compiler.js";
import { resolveExecutable } from "./process-tree.js";

const execFileAsync = promisify(execFile);

export async function listRepoFiles(root: string, denyPaths: string[]): Promise<string[]> {
  const git = resolveExecutable("git", ["ls-files", "-t", "-z", "--cached", "--others", "--deleted", "--exclude-standard"], { cwd: root });
  const { stdout } = await execFileAsync(git.command, git.args, {
    cwd: root, shell: false, windowsHide: true, maxBuffer: 10 * 1024 * 1024
  });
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
