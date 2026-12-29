import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AttachedFolderSchema, type AcpProjectConfig, type AttachedFolder, type AttachedFolderInput
} from "@acp/shared";
import { effectiveDenyPaths, matchDenyPath } from "./worktree-bootstrap.js";

export const ATTACHED_FOLDER_EXTRA_DENY = [".obsidian", ".trash", ".git"] as const;
export const MAX_ATTACHED_DIR_CHARS = 4_000;

export interface AttachedFolderPolicyOptions {
  workspaceRoot: string;
  dataDir: string;
  configDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function coded(code: "BAD_REQUEST" | "FORBIDDEN", message: string): Error {
  return Object.assign(new Error(message), { code });
}

function contains(paths: typeof path, parent: string, child: string): boolean {
  const relative = paths.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + paths.sep) && !paths.isAbsolute(relative);
}

function overlaps(paths: typeof path, a: string, b: string): boolean {
  return contains(paths, a, b) || contains(paths, b, a);
}

function protectedPath(directory: string): string {
  try {
    return fs.realpathSync.native(directory);
  } catch {
    // Configuration and data directories may not have been created yet.
    return directory;
  }
}

function isProtectedDir(paths: typeof path, directory: string, resolved: string, realPath: string): boolean {
  return contains(paths, directory, resolved) || contains(paths, directory, realPath) ||
    contains(paths, protectedPath(directory), realPath);
}

function isWindowsSystemDir(resolved: string, realPath: string, env: NodeJS.ProcessEnv): boolean {
  const { root } = path.win32.parse(realPath);
  const systemDirs = [
    ...["Windows", "Program Files", "Program Files (x86)"].map(name => path.win32.join(root, name)),
    env.SystemRoot, env.WINDIR, env.ProgramFiles, env["ProgramFiles(x86)"]
  ];
  return systemDirs.some(dir => dir && isProtectedDir(path.win32, dir, resolved, realPath));
}

export function validateAttachedFolder(
  rawPath: string, opts: AttachedFolderPolicyOptions
): { realPath: string; defaultLabel: string } {
  if (!rawPath || rawPath.includes("\0")) throw coded("BAD_REQUEST", "Invalid folder path.");
  const windows = (opts.platform ?? process.platform) === "win32";
  const paths = windows ? path.win32 : path.posix;
  const resolved = paths.resolve(rawPath);
  let realPath: string | undefined;
  try {
    if (fs.statSync(resolved).isDirectory()) realPath = fs.realpathSync.native(resolved);
  } catch {
    throw coded("BAD_REQUEST", "Folder is missing or inaccessible.");
  }
  if (!realPath) throw coded("BAD_REQUEST", "Expected a directory.");

  const home = protectedPath(opts.homeDir ?? os.homedir());
  if (paths.parse(realPath).root === realPath || paths.relative(home, realPath) === "") {
    throw coded("FORBIDDEN", "Filesystem roots and the home directory cannot be attached.");
  }
  const sensitive = [".ssh", ".gnupg", ".aws", ".claude", ".codex"];
  if (sensitive.some(name => isProtectedDir(paths, paths.join(home, name), resolved, realPath)) ||
      (windows && isWindowsSystemDir(resolved, realPath, opts.env ?? process.env))) {
    throw coded("FORBIDDEN", "Sensitive home and system directories cannot be attached.");
  }
  const protectedDirs = [opts.dataDir, opts.configDir, opts.workspaceRoot];
  if (protectedDirs.some(dir => dir && overlaps(paths, protectedPath(dir), realPath))) {
    throw coded("FORBIDDEN", "Folder overlaps the workspace, data or configuration directory.");
  }
  return { realPath, defaultLabel: (paths.basename(realPath) || realPath).slice(0, 80) };
}

function checkOverlap(folders: readonly AttachedFolder[], realPath: string, opts: AttachedFolderPolicyOptions) {
  const paths = (opts.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  if (folders.some(folder => overlaps(paths, folder.path, realPath))) {
    throw coded("BAD_REQUEST", "Attached folders must be distinct and must not overlap.");
  }
}

export function validateAttachedFolders(
  inputs: readonly AttachedFolderInput[], opts: AttachedFolderPolicyOptions
): AttachedFolder[] {
  const folders: AttachedFolder[] = [];
  for (const input of inputs) {
    const { realPath, defaultLabel } = validateAttachedFolder(input.path, opts);
    checkOverlap(folders, realPath, opts);
    const parsed = AttachedFolderSchema.safeParse({
      id: randomUUID(), path: realPath, label: input.label?.trim() || defaultLabel,
      access: input.access ?? "read-only"
    });
    if (!parsed.success) {
      throw coded("BAD_REQUEST", "Canonical folder path exceeds the allowed length or is invalid.");
    }
    folders.push(parsed.data);
  }
  return folders;
}

export function fitAttachedFoldersForArgv(
  folders: readonly AttachedFolder[]
): { fitted: AttachedFolder[]; skipped: AttachedFolder[]; argvCost: number } {
  const fitted: AttachedFolder[] = [];
  const skipped: AttachedFolder[] = [];
  let argvCost = 0;
  for (const folder of folders) {
    const cost = folder.path.length + 13; // --add-dir "<path>" plus a trailing space
    if (argvCost + cost > MAX_ATTACHED_DIR_CHARS) {
      skipped.push(folder);
      continue;
    }
    fitted.push(folder);
    argvCost += cost;
  }
  return { fitted, skipped, argvCost };
}

export function resolveActiveAttachedFolders(
  folders: readonly AttachedFolder[], opts: AttachedFolderPolicyOptions
): { active: AttachedFolder[]; warnings: string[] } {
  const paths = (opts.platform ?? process.platform) === "win32" ? path.win32 : path.posix;
  const active: AttachedFolder[] = [];
  const warnings: string[] = [];
  for (const folder of folders) {
    try {
      const { realPath } = validateAttachedFolder(folder.path, opts);
      if (paths.relative(folder.path, realPath) !== "") {
        throw coded("FORBIDDEN", "Target path changed; re-add this folder to approve the new location.");
      }
      checkOverlap(active, realPath, opts);
      active.push({ ...folder, path: realPath });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Folder validation failed.";
      warnings.push('Skipped attached folder "' + folder?.label + '": ' + reason);
    }
  }
  return { active, warnings };
}

const skipScan = new Set([".git", "node_modules", ".venv", "dist"]);

export function collectAttachedDeniedPaths(
  folders: readonly AttachedFolder[], acpConfig: AcpProjectConfig | null
): string[] {
  const denied = new Set<string>();
  const patterns = effectiveDenyPaths(acpConfig);
  function denyDirectory(fullPath: string): void {
    denied.add(fullPath);
    denied.add(path.join(fullPath, "**"));
  }
  for (const folder of folders) {
    const metadata = new Set(ATTACHED_FOLDER_EXTRA_DENY.map(name => path.join(folder.path, name)));
    for (const directory of metadata) denyDirectory(directory);
    const negations = patterns
      .filter(raw => raw.startsWith("!"))
      .map(raw => raw.slice(1).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+|\/+$/g, ""));
    for (const raw of patterns) {
      if (raw.startsWith("!")) continue;
      // Claude/agy deny rules lack gitignore negation, so skip raw globs that would block explicit exceptions.
      if (negations.some(sample => sample && matchDenyPath(sample, [raw]))) continue;
      const pat = raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (pat.startsWith("/")) {
        const rel = pat.replace(/^\/+/, "");
        const fullPath = path.join(folder.path, rel);
        if (raw.endsWith("/")) denyDirectory(fullPath);
        else denied.add(fullPath);
      } else {
        denied.add(path.join(folder.path, pat));
        denied.add(path.join(folder.path, "**", pat));
      }
    }
    let remaining = 500;
    function scan(relative: string, depth: number): void {
      const directory = path.join(folder.path, relative);
      let entries: fs.Dir | undefined;
      try {
        entries = fs.opendirSync(directory);
        while (remaining > 0) {
          const entry = entries.readSync();
          if (!entry) break;
          remaining--;
          const child = path.join(relative, entry.name);
          const fullPath = path.join(folder.path, child);
          if (metadata.has(fullPath)) continue;
          if (matchDenyPath(child, patterns)) denied.add(fullPath);
          else if (remaining > 0 && depth < 3 && entry.isDirectory() && !skipScan.has(entry.name)) {
            scan(child, depth + 1);
          }
        }
      } catch {
        // A directory may disappear or become unreadable after validation.
        denyDirectory(directory);
      } finally {
        entries?.closeSync();
      }
    }
    scan("", 1);
  }
  return [...denied];
}

export function formatAttachedFoldersPrompt(folders: readonly AttachedFolder[], forceReadOnly: boolean): string {
  if (!folders.length) return "";
  const lines = folders.map(folder => {
    const access = forceReadOnly ? "read-only" : folder.access;
    return "- " + folder.label + " (" + access + "): " + folder.path;
  });
  return [
    "# Attached Folders", ...lines,
    "Do not read or edit .git, .obsidian, .trash, or protected secret files inside attached folders."
  ].join("\n");
}
