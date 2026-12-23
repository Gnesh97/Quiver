import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_DENY_PATHS, type AcpProjectConfig } from "@acp/shared";
import { resolveExecutable } from "./process-tree.js";

const execFileAsync = promisify(execFile);

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\?/g, ".").replace(/\0/g, ".*");
  return new RegExp(`^${pattern}$`, "i");
}

export function matchDenyPath(relPath: string, patterns: string[]): boolean {
  const norm = path.posix.normalize(relPath.replace(/\\/g, "/"));
  const base = path.posix.basename(norm);
  let denied = false;
  for (const raw of patterns) {
    const isNegated = raw.startsWith("!");
    const pat = (isNegated ? raw.slice(1) : raw).replace(/\\/g, "/");
    const re = globToRegExp(pat);
    if (re.test(norm) || re.test(base)) denied = !isNegated;
  }
  return denied;
}

function resolveContained(baseDir: string, relPath: string): string {
  const root = path.resolve(baseDir);
  const full = path.resolve(root, relPath.replace(/\\/g, path.sep));
  const relative = path.relative(root, full);
  if (!relative) {
    throw new Error(`Path must point inside the repository, not the repository root: ${relPath}`);
  }
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes repository root: ${relPath}`);
  }
  return full;
}

function lstatIfExists(filePath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(filePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

// A lexical path inside the worktree can still traverse a link into the parent repo.
function assertNoSymbolicLinks(baseDir: string, fullPath: string, allowLeafLink = false): void {
  const parts = path.relative(path.resolve(baseDir), fullPath).split(path.sep);
  const checkedParts = allowLeafLink ? parts.slice(0, -1) : parts;
  let current = path.resolve(baseDir);
  for (const part of checkedParts) {
    current = path.join(current, part);
    const stat = lstatIfExists(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error(`Bootstrap path traverses a symbolic link: ${current}`);
  }
}

function mergeEnvTemplate(template: string, overrides: Record<string, string>): string {
  const remaining = new Map(Object.entries(overrides));
  const lines = template.replace(/\r\n/g, "\n").split("\n").map((line) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (match?.[1] && remaining.has(match[1])) {
      const value = remaining.get(match[1])!;
      remaining.delete(match[1]);
      return `${match[1]}=${value}`;
    }
    return line;
  });
  for (const [key, value] of remaining) lines.push(`${key}=${value}`);
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function unlinkSafe(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EISDIR") {
      fs.rmdirSync(targetPath);
      return;
    }
    throw err;
  }
}

export interface WorktreeBootstrapResult {
  linkedPaths: string[];
  copiedPaths: string[];
  injectedEnvPath: string | null;
  deniedAbsPaths: string[];
  warnings: string[];
}

export class WorktreeBootstrapManager {
  async apply(opts: {
    repoPath: string;
    worktreePath: string;
    config: AcpProjectConfig | null;
    allowCommands?: boolean;
  }): Promise<WorktreeBootstrapResult> {
    const { repoPath, worktreePath, config, allowCommands } = opts;
    const denyPaths = config?.env.denyPaths ?? DEFAULT_DENY_PATHS;
    const linkedPaths: string[] = [];
    const copiedPaths: string[] = [];
    const warnings: string[] = [];
    let injectedEnvPath: string | null = null;

    for (const rel of config?.bootstrap.link ?? []) {
      const src = resolveContained(repoPath, rel);
      const dst = resolveContained(worktreePath, rel);
      if (matchDenyPath(rel, denyPaths)) {
        warnings.push(`Blocked linking denied path: ${rel}`);
        continue;
      }
      assertNoSymbolicLinks(repoPath, src);
      assertNoSymbolicLinks(worktreePath, dst, true);
      if (!fs.existsSync(src)) {
        warnings.push(`Bootstrap link source missing: ${rel}`);
        continue;
      }
      if (lstatIfExists(dst)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const isDir = fs.statSync(src).isDirectory();
      const linkType = isDir ? (process.platform === "win32" ? "junction" : "dir") : "file";
      fs.symlinkSync(src, dst, linkType);
      linkedPaths.push(rel);
    }

    for (const rel of config?.bootstrap.copy ?? []) {
      const src = resolveContained(repoPath, rel);
      const dst = resolveContained(worktreePath, rel);
      if (matchDenyPath(rel, denyPaths)) {
        warnings.push(`Blocked copying denied path: ${rel}`);
        continue;
      }
      assertNoSymbolicLinks(repoPath, src);
      assertNoSymbolicLinks(worktreePath, dst);
      if (!fs.existsSync(src)) {
        warnings.push(`Bootstrap copy source missing: ${rel}`);
        continue;
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, {
        recursive: true,
        filter: (candidate) => {
          const innerRel = path.relative(repoPath, candidate);
          if (matchDenyPath(innerRel, denyPaths) || fs.lstatSync(candidate).isSymbolicLink()) return false;
          assertNoSymbolicLinks(worktreePath, resolveContained(worktreePath, innerRel));
          return true;
        }
      });
      copiedPaths.push(rel);
    }

    if (config?.env.template) {
      const tplPath = resolveContained(repoPath, config.env.template);
      const targetPath = resolveContained(worktreePath, config.env.target);
      assertNoSymbolicLinks(repoPath, tplPath);
      assertNoSymbolicLinks(worktreePath, targetPath);
      if (fs.existsSync(tplPath)) {
        const rendered = mergeEnvTemplate(fs.readFileSync(tplPath, "utf8"), config.env.overrides);
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, rendered, "utf8");
        injectedEnvPath = targetPath;
      } else {
        warnings.push(`Env template not found: ${config.env.template}`);
      }
    }

    const prepareCommands = config?.bootstrap.prepareCommands ?? [];
    if (prepareCommands.length > 0) {
      if (allowCommands !== true) {
        warnings.push("Skipped prepareCommands (workspace allowBootstrapCommands is false)");
      } else {
        for (const spec of prepareCommands) {
          const resolved = resolveExecutable(spec.command, spec.args);
          await execFileAsync(resolved.command, resolved.args, {
            cwd: worktreePath,
            shell: false,
            windowsHide: true,
            timeout: spec.timeoutSec * 1000
          });
        }
      }
    }

    return {
      linkedPaths,
      copiedPaths,
      injectedEnvPath,
      deniedAbsPaths: this.collectDeniedAbsPaths(repoPath, worktreePath, config),
      warnings
    };
  }

  async cleanup(opts: {
    worktreePath: string;
    config: AcpProjectConfig | null;
    allowCommands?: boolean;
  }): Promise<void> {
    const { worktreePath, config, allowCommands } = opts;
    if (allowCommands === true) {
      for (const spec of config?.bootstrap.cleanupCommands ?? []) {
        try {
          const resolved = resolveExecutable(spec.command, spec.args);
          await execFileAsync(resolved.command, resolved.args, {
            cwd: worktreePath,
            shell: false,
            windowsHide: true,
            timeout: spec.timeoutSec * 1000
          });
        } catch {
          // Best-effort cleanup hook
        }
      }
    }
    for (const rel of config?.bootstrap.link ?? []) {
      const dst = resolveContained(worktreePath, rel);
      assertNoSymbolicLinks(worktreePath, dst, true);
      if (lstatIfExists(dst)?.isSymbolicLink()) unlinkSafe(dst);
    }
  }

  collectDeniedAbsPaths(repoPath: string, worktreePath: string, config: AcpProjectConfig | null): string[] {
    const denyPaths = config?.env.denyPaths ?? DEFAULT_DENY_PATHS;
    const found = new Set<string>();
    const readDir = (dir: string): fs.Dirent[] => {
      try {
        return fs.lstatSync(dir).isDirectory() ? fs.readdirSync(dir, { withFileTypes: true }) : [];
      } catch {
        return [];
      }
    };
    const scanDir = (base: string, relDir: string, allowEnvTarget?: string) => {
      const fullDir = relDir ? path.join(base, relDir) : base;
      for (const entry of readDir(fullDir)) {
        if (found.size >= 500) return;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        const fullPath = path.resolve(base, rel);
        if (allowEnvTarget && !path.relative(fullPath, allowEnvTarget)) continue;
        if (matchDenyPath(rel, denyPaths)) found.add(fullPath);
      }
    };

    const scanRoot = (root: string, allowEnvTarget?: string) => {
      scanDir(root, "", allowEnvTarget);
      for (const sub of ["apps", "packages"]) {
        for (const child of readDir(path.join(root, sub))) {
          if (found.size >= 500) return;
          if (child.isDirectory()) scanDir(root, `${sub}/${child.name}`, allowEnvTarget);
        }
      }
    };

    scanRoot(repoPath);
    scanRoot(worktreePath, config?.env.template ? resolveContained(worktreePath, config.env.target) : undefined);
    return Array.from(found);
  }
}
