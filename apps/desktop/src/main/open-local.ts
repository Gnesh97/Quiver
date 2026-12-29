import fs from "node:fs";
import path from "node:path";

export function isPathWithinRoot(
  targetPath: string,
  rootPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const p = platform === "win32" ? path.win32 : path.posix;
  const target = p.resolve(targetPath);
  const root = p.resolve(rootPath);
  const windows = platform === "win32";
  const from = windows ? root.toLowerCase() : root;
  const to = windows ? target.toLowerCase() : target;
  if (windows && p.parse(from).root !== p.parse(to).root) return false;

  const rel = p.relative(from, to);
  return rel === "" || (!p.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + p.sep));
}

function isValidPath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export function resolveAllowedLocalFile(
  targetPath: unknown,
  allowedRoots: readonly string[],
  deps: {
    realpath?: (p: string) => string;
    isFile?: (p: string) => boolean;
    platform?: NodeJS.Platform;
  } = {}
): string {
  const {
    realpath = fs.realpathSync.native,
    isFile = (file: string) => fs.statSync(file).isFile(),
    platform = process.platform
  } = deps;
  const p = platform === "win32" ? path.win32 : path.posix;
  if (!isValidPath(targetPath) || !p.isAbsolute(targetPath)) throw new Error("Invalid file path");

  const realTarget = realpath(targetPath);
  if (!isFile(realTarget)) throw new Error("Invalid file path");

  for (const root of allowedRoots) {
    if (!isValidPath(root)) continue;
    let realRoot: string;
    try {
      realRoot = realpath(root);
    } catch {
      continue;
    }
    if (isPathWithinRoot(realTarget, realRoot, platform)) return realTarget;
  }
  throw new Error("File is outside allowed folders");
}

export function buildObsidianOpenUrl(realFilePath: string): string {
  if (!isValidPath(realFilePath)) throw new Error("Invalid file path");
  return "obsidian://open?path=" + encodeURIComponent(realFilePath);
}
