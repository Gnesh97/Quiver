import fs from "node:fs";
import path from "node:path";
import { DEFAULT_DENY_PATHS, type AcpProjectConfig } from "@acp/shared";
import { childEnv, runProcess } from "./process-tree.js";

const SKIP_SCAN_DIRS = new Set([".git", "node_modules", ".venv", "dist"]);
/** Hold other people's packages, which bundle certificates and test keys. */
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "vendor"]);
const BUNDLED_FILE_PATTERNS = new Set(["*.pem", "*.key"]);
const MAX_LISTED_FILES = 20;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_ENTRIES = 500;
const MAX_LINK_SCAN_ENTRIES = 20_000;

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replace(/\*\*\//g, "\x01")
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/\x01/g, "(?:.*/)?")
    .replace(/\x00/g, ".*");
  return new RegExp(`^${pattern}$`, "i");
}

export function effectiveDenyPaths(config: AcpProjectConfig | null): string[] {
  const merged = [...DEFAULT_DENY_PATHS, ...(config?.env.denyPaths ?? [])];
  return Array.from(new Set(merged));
}

/** The deny patterns for files of dependency directories: without the defaults for certificates, unless the user listed them. */
function bundledDenyPaths(config: AcpProjectConfig | null): string[] {
  const own = config?.env.denyPaths ?? [];
  // The schema fills in the defaults when the user configured nothing.
  const isDefault = own.join("\n") === DEFAULT_DENY_PATHS.join("\n");
  return effectiveDenyPaths(config).filter((pattern) => !BUNDLED_FILE_PATTERNS.has(pattern) || (!isDefault && own.includes(pattern)));
}

/**
 * Why a directory must not be linked, or null; adds the files that only bundledPatterns allow to exempted. A link exposes the whole directory, so one that is too large to check
 * is refused. Dependency directories often are, so what is beyond the limit is not checked there.
 */
function linkBlocker(rootDir: string, baseRel: string, denyPaths: string[], bundledPatterns: string[], exempted: string[]): string | null {
  const base = path.posix.normalize(baseRel.replace(/\\/g, "/")).replace(/\/$/, "");
  const baseName = path.posix.basename(base);
  const maxEntries = SKIP_SCAN_DIRS.has(baseName) ? MAX_SCAN_ENTRIES : MAX_LINK_SCAN_ENTRIES;
  const mayExceed = SKIP_SCAN_DIRS.has(baseName) || DEPENDENCY_DIRS.has(baseName);
  const dirs = [""];
  let entryCount = 0;
  // Breadth first; grows while it runs.
  for (const dir of dirs) {
    if (entryCount > maxEntries) return mayExceed ? null : `more than ${maxEntries} entries to check`;
    const isBundled = `${base}/${dir}`.split("/").some((part) => DEPENDENCY_DIRS.has(part));
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(rootDir, dir), { withFileTypes: true });
    } catch {
      return `cannot read ${base}/${dir}`;
    }
    entryCount += entries.length;
    for (const entry of entries) {
      const rel = `${base}/${dir}${entry.name}`;
      if (isDeniedEntry(rel, denyPaths)) {
        if (!isBundled || entry.isDirectory() || isDeniedEntry(rel, bundledPatterns)) return rel;
        exempted.push(rel);
      }
      if (entry.isDirectory() && !SKIP_SCAN_DIRS.has(entry.name)) dirs.push(`${dir}${entry.name}/`);
    }
  }
  return null;
}

/** Whether a pattern names this very path. The last matching pattern wins. */
function isDeniedEntry(norm: string, patterns: string[]): boolean {
  const base = path.posix.basename(norm);
  let denied = false;
  for (const raw of patterns) {
    const isNegated = raw.startsWith("!");
    const pat = (isNegated ? raw.slice(1) : raw).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    // As in .gitignore, a leading slash anchors the pattern to the repository root.
    const isAnchored = pat.startsWith("/");
    const re = globToRegExp(pat.replace(/^\/+|\/+$/g, ""));
    if (re.test(norm) || (!isAnchored && re.test(base))) denied = !isNegated;
  }
  return denied;
}

/** A denied directory covers everything below it, even what a negated pattern names. */
export function matchDenyPath(relPath: string, patterns: string[]): boolean {
  const parts = path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/\/$/, "").split("/");
  return parts.some((_, i) => isDeniedEntry(parts.slice(0, i + 1).join("/"), patterns));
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

function renderTaskEnv(
  overrides: Record<string, string>,
  taskEnv: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(Object.entries(overrides).map(([key, value]) => [
    key,
    value.replace(/\$\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(taskEnv, name) ? taskEnv[name]! : match))
  ]));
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

function unlinkAllLinks(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) unlinkSafe(file);
    else if (entry.isDirectory()) unlinkAllLinks(file);
  }
}

export interface WorktreeBootstrapResult {
  linkedPaths: string[];
  copiedPaths: string[];
  injectedEnvPath: string | null;
  deniedAbsPaths: string[];
  warnings: string[];
}

/** Kept in the worktree's own git folder: null where there is none. */
function recordFile(worktreePath: string): string | null {
  try {
    const gitDir = fs.readFileSync(path.join(worktreePath, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    return path.resolve(worktreePath, gitDir, "acp-bootstrapped");
  } catch {
    return null;
  }
}

/** What the bootstrap ever put into the worktree, also what the config no longer names: it must not be committed. */
export function bootstrappedPaths(worktreePath: string): string[] {
  const file = recordFile(worktreePath);
  return file && fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as string[]) : [];
}

export class WorktreeBootstrapManager {
  async apply(opts: {
    repoPath: string;
    worktreePath: string;
    config: AcpProjectConfig | null;
    allowCommands?: boolean;
    taskEnv?: Record<string, string>;
    /** Ends a running prepare command with its whole process tree. */
    signal?: AbortSignal;
  }): Promise<WorktreeBootstrapResult> {
    const { repoPath, worktreePath, config, allowCommands, taskEnv = {}, signal } = opts;
    const denyPaths = effectiveDenyPaths(config);
    const linkedPaths: string[] = [];
    const copiedPaths: string[] = [];
    const warnings: string[] = [];
    let injectedEnvPath: string | null = null;

    // Before anything is copied, so that a bootstrap that stops half way has recorded it too.
    const record = recordFile(worktreePath);
    const targets = [...(config?.bootstrap.link ?? []), ...(config?.bootstrap.copy ?? []),
      ...(config?.env.template ? [config.env.target] : [])];
    if (record && targets.length > 0) {
      fs.writeFileSync(record, JSON.stringify([...new Set([...bootstrappedPaths(worktreePath), ...targets])]));
    }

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
      const isDir = fs.statSync(src).isDirectory();
      if (isDir) {
        const exempted: string[] = [];
        const blocker = linkBlocker(src, rel, denyPaths, bundledDenyPaths(config), exempted);
        if (blocker) {
          warnings.push(`Blocked linking directory that may expose denied paths: ${rel} (${blocker})`);
          continue;
        }
        if (exempted.length > 0) {
          const more = exempted.length - MAX_LISTED_FILES;
          warnings.push(`Linked ${rel} although it holds certificate or key files, as dependencies often do. To refuse that, list *.pem ` +
            `and *.key in env.denyPaths: ${exempted.slice(0, MAX_LISTED_FILES).join(", ")}${more > 0 ? ` and ${more} more` : ""}`);
        }
      }
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const linkType = isDir ? (process.platform === "win32" ? "junction" : "dir") : "file";
      try {
        fs.symlinkSync(src, dst, linkType);
        linkedPaths.push(rel);
      } catch (err: unknown) {
        if (!isDir && (err as NodeJS.ErrnoException).code === "EPERM") {
          fs.copyFileSync(src, dst);
          copiedPaths.push(rel);
          warnings.push(`Copied file instead of symlink due to EPERM: ${rel}`);
        } else {
          throw err;
        }
      }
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
      if (matchDenyPath(config.env.template, denyPaths)) {
        throw new Error(`Refusing to use denied path as env.template: ${config.env.template}`);
      }
      const tplPath = resolveContained(repoPath, config.env.template);
      const targetPath = resolveContained(worktreePath, config.env.target);
      assertNoSymbolicLinks(repoPath, tplPath);
      assertNoSymbolicLinks(worktreePath, targetPath);
      if (fs.existsSync(tplPath)) {
        const rendered = mergeEnvTemplate(fs.readFileSync(tplPath, "utf8"), renderTaskEnv(config.env.overrides, taskEnv));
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
          await runProcess(spec.command, spec.args, {
            cwd: worktreePath, env: childEnv(taskEnv), timeoutMs: spec.timeoutSec * 1000, signal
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
    taskEnv?: Record<string, string>;
    /** For a worktree about to be deleted whose own config is lost, so that its links are unknown. */
    allLinks?: boolean;
  }): Promise<void> {
    const { worktreePath, config, allowCommands, taskEnv } = opts;
    if (allowCommands === true) {
      for (const spec of config?.bootstrap.cleanupCommands ?? []) {
        try {
          await runProcess(spec.command, spec.args, {
            cwd: worktreePath, env: childEnv(taskEnv), timeoutMs: spec.timeoutSec * 1000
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
    if (opts.allLinks && fs.existsSync(worktreePath)) unlinkAllLinks(worktreePath);
  }

  collectDeniedAbsPaths(repoPath: string, worktreePath: string, config: AcpProjectConfig | null): string[] {
    const denyPaths = effectiveDenyPaths(config);
    const found = new Set<string>();
    const scanDir = (base: string, relDir: string, depth: number, allowEnvTarget?: string) => {
      if (depth > MAX_SCAN_DEPTH || found.size >= MAX_SCAN_ENTRIES) return;
      const fullDir = relDir ? path.join(base, relDir) : base;
      let entries: fs.Dirent[];
      try {
        entries = fs.lstatSync(fullDir).isDirectory() ? fs.readdirSync(fullDir, { withFileTypes: true }) : [];
      } catch {
        return;
      }
      for (const entry of entries) {
        if (found.size >= MAX_SCAN_ENTRIES) return;
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        const fullPath = path.resolve(base, rel);
        if (entry.isSymbolicLink()) continue;
        if (allowEnvTarget && !path.relative(fullPath, allowEnvTarget)) continue;
        // Not matchDenyPath: listing all contents of a denied directory would use up the cap.
        if (isDeniedEntry(rel, denyPaths)) found.add(fullPath);
        if (entry.isDirectory() && !SKIP_SCAN_DIRS.has(entry.name)) {
          scanDir(base, rel, depth + 1, allowEnvTarget);
        }
      }
    };

    scanDir(repoPath, "", 0);
    scanDir(worktreePath, "", 0, config?.env.template ? resolveContained(worktreePath, config.env.target) : undefined);
    return Array.from(found);
  }
}
