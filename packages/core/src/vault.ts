import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_DENY_PATHS, SafeRelPathSchema, VaultConfigSchema,
  type AttachedFolder, type VaultConfig, type Workspace
} from "@acp/shared";
import { ATTACHED_FOLDER_EXTRA_DENY, validateAttachedFolder } from "./attached-folders.js";
import { atomicRewriteFile } from "./atomic-write.js";
import { childEnv, ProcessError, runProcess } from "./process-tree.js";
import { matchDenyPath } from "./worktree-bootstrap.js";

export interface VaultPolicyOptions {
  dataDir: string;
  configDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function validateVaultRoot(rawPath: string, opts: VaultPolicyOptions): string {
  const realPath = validateAttachedFolder(rawPath, {
    ...opts, workspaceRoot: path.join(opts.dataDir, "__vault_sentinel__")
  }).realPath;
  const segments = realPath.replace(/\\/g, "/").toLowerCase().split("/");
  if (segments.some(segment => ATTACHED_FOLDER_EXTRA_DENY.some(name => name === segment))) {
    throw coded("FORBIDDEN", "Protected directory cannot be used as a vault root.");
  }
  return realPath;
}

function coded(code: "BAD_REQUEST" | "FORBIDDEN", message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function isForbiddenVaultRelPath(relPath: string): boolean {
  const norm = relPath.trim().replace(/\\/g, "/");
  if (!norm || norm.includes("\0") || norm.startsWith("/") || /(?:^|\/)[a-z]:/i.test(norm)) return true;
  const segments = norm.toLowerCase().split("/");
  return segments.some(segment => segment === ".." || ATTACHED_FOLDER_EXTRA_DENY.some(name => name === segment)) ||
    matchDenyPath(norm, DEFAULT_DENY_PATHS);
}

function checkedPath(relPath: string): string {
  const parsed = SafeRelPathSchema.safeParse(relPath);
  if (!parsed.success) throw coded("BAD_REQUEST", "Invalid relative vault path.");
  if (isForbiddenVaultRelPath(relPath)) throw coded("FORBIDDEN", "Protected vault path.");
  return parsed.data.replace(/\\/g, "/");
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function resolveInside(root: string, rel: string): string {
  let current = root;
  for (const segment of rel.split("/")) {
    const next = path.join(current, segment);
    try {
      current = fs.realpathSync.native(next);
    } catch (error) {
      // A dangling link has no real path but can still redirect a later write.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") throw coded("BAD_REQUEST", "Expected a directory in the vault path.");
      if (code !== "ENOENT" || fs.lstatSync(next, { throwIfNoEntry: false })) {
        throw coded("FORBIDDEN", "Cannot safely resolve vault path.");
      }
      current = next;
    }
    if (!inside(root, current) || (current !== root && isForbiddenVaultRelPath(path.relative(root, current)))) {
      throw coded("FORBIDDEN", "Vault path escapes its folder or targets a protected path.");
    }
  }
  if (current === root) throw coded("FORBIDDEN", "Expected a path inside the vault folder.");
  return current;
}

export function resolveVaultSubpath(
  vaultRoot: string, relSubpath: string, opts?: { allowMissing?: boolean }
): string {
  const rel = checkedPath(relSubpath);
  const rootReal = fs.realpathSync.native(vaultRoot);
  const target = resolveInside(rootReal, rel);
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (stat ? !stat.isDirectory() : !opts?.allowMissing) {
    throw coded("BAD_REQUEST", "Vault folder is missing or is not a directory.");
  }
  return target;
}

export function isMarkdownRelPath(relPath: string): boolean {
  return /\.(?:md|markdown)$/i.test(relPath);
}

export function resolveVaultEditPath(vaultRoot: string, vaultSubpath: string, editRelPath: string): string {
  const rel = checkedPath(editRelPath);
  if (!isMarkdownRelPath(rel)) throw coded("BAD_REQUEST", "Vault edits require a Markdown file.");
  const subRoot = resolveVaultSubpath(vaultRoot, vaultSubpath, { allowMissing: true });
  // Check the original leaf before realpath follows a symlink.
  const stat = fs.lstatSync(path.join(subRoot, rel), { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw coded("FORBIDDEN", "Vault edit target must be a regular file.");
  return resolveInside(subRoot, rel);
}

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function readFileHash(filePath: string): string | null {
  try {
    return sha256(fs.readFileSync(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function loadVaultConfig(configFile: string): VaultConfig {
  try {
    return VaultConfigSchema.parse(JSON.parse(fs.readFileSync(configFile, "utf8")));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== "ENOENT") throw error;
    return VaultConfigSchema.parse({});
  }
}

export async function saveVaultConfig(configFile: string, config: VaultConfig): Promise<VaultConfig> {
  const parsed = VaultConfigSchema.parse(config);
  const json = JSON.stringify(parsed, null, 2) + "\n";
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  if (fs.existsSync(configFile)) {
    await atomicRewriteFile({
      filePath: configFile, transform: () => json, editedMessage: "Vault configuration changed during save."
    });
  } else {
    const temp = configFile + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, configFile);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return parsed;
}

export function resolveReadOnlyVaultFolders(
  config: VaultConfig, workspace: Workspace, opts: VaultPolicyOptions
): { active: AttachedFolder[]; warnings: string[] } {
  const active: AttachedFolder[] = [];
  const warnings: string[] = [];
  if (!config.rootPath) return { active, warnings };
  let root: string;
  try {
    root = validateVaultRoot(config.rootPath, opts);
  } catch (error) {
    return { active, warnings: ["Skipped vault root: " + (error instanceof Error ? error.message : "Invalid folder.")] };
  }
  const folders = [...config.sharedFolders, ...(workspace.vaultSubpath ? [workspace.vaultSubpath] : [])];
  for (const rel of folders) {
    try {
      const real = resolveVaultSubpath(root, rel);
      if (active.some(folder => folder.path === real)) continue;
      if (active.some(folder => inside(folder.path, real) || inside(real, folder.path))) {
        throw coded("FORBIDDEN", "Folder overlaps another vault folder.");
      }
      validateAttachedFolder(real, { ...opts, workspaceRoot: workspace.rootPath });
      active.push({ id: "vault:" + rel, path: real, label: path.basename(real) || rel, access: "read-only" });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid folder.";
      warnings.push('Skipped vault folder "' + rel + '": ' + reason);
    }
  }
  return { active, warnings };
}

export interface VaultGitOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

async function git(vaultRoot: string, args: string[], opts?: VaultGitOptions): Promise<string> {
  const { stdout } = await runProcess("git", ["-c", "core.quotePath=false", "-c", "color.ui=false", ...args], {
    cwd: vaultRoot, env: childEnv(), timeoutMs: opts?.timeoutMs ?? 30_000, signal: opts?.signal
  });
  return stdout.trim();
}

export async function gitRepoTopLevel(vaultRoot: string, opts?: VaultGitOptions): Promise<string | null> {
  try {
    return path.normalize(await git(vaultRoot, ["rev-parse", "--show-toplevel"], opts));
  } catch (error) {
    if (error instanceof ProcessError && error.reason === "128") return null;
    throw error;
  }
}

export async function isVaultGitRepo(vaultRoot: string, opts?: VaultGitOptions): Promise<boolean> {
  return (await gitRepoTopLevel(vaultRoot, opts)) !== null;
}

function gitPaths(topLevel: string, absFiles: string[]) {
  return absFiles.map(file => {
    const rel = path.relative(topLevel, file);
    if (!path.isAbsolute(file) || !rel || !inside(topLevel, file)) {
      throw coded("FORBIDDEN", "File must be inside the Git repository.");
    }
    // Anchor at the repo root even when the vault is nested, and treat glob characters literally.
    const name = rel.split(path.sep).join("/");
    return { name, pathspec: ":(top,literal)" + name };
  });
}

async function restoreIndex(topLevel: string, names: string[], snapshot: string): Promise<void> {
  const entries = snapshot.split("\0").filter(Boolean).map(record => {
    const tab = record.indexOf("\t");
    const [mode, hash, stage] = record.slice(0, tab).split(" ");
    return { mode, hash, stage, name: record.slice(tab + 1), record };
  });
  const cleanup = { timeoutMs: 5_000 };
  for (const name of names) {
    const previous = entries.filter(entry => entry.name === name);
    const entry = previous[0];
    try {
      if (entry?.stage === "0") {
        await git(topLevel, ["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.hash},${name}`], cleanup);
      } else {
        await git(topLevel, ["update-index", "--force-remove", "--", name], cleanup);
        if (entry) {
          // cacheinfo only supports stage zero. Replay all conflict stages verbatim.
          await runProcess("git", ["update-index", "-z", "--index-info"], {
            cwd: topLevel, env: childEnv(), ...cleanup,
            stdin: previous.map(item => item.record + "\0").join("")
          });
        }
      }
    } catch (error) {
      console.error("[acp-core] Failed to restore vault index entry:", error);
    }
  }
}

export async function commitVaultFiles(
  vaultRoot: string, absFiles: string[], message: string, opts?: VaultGitOptions
): Promise<string | null> {
  if (!absFiles.length) return null;
  const topLevel = await gitRepoTopLevel(vaultRoot, opts);
  if (!topLevel) return null;
  const paths = gitPaths(topLevel, absFiles);
  const pathspecs = paths.map(file => file.pathspec);
  if (!await git(vaultRoot, ["status", "--porcelain", "--", ...pathspecs], opts)) return null;
  // Do not overwrite or auto-commit target notes that already have staged user changes.
  if (await git(vaultRoot, ["diff", "--cached", "--name-only", "-z", "--", ...pathspecs], opts)) return null;
  const snapshot = await git(vaultRoot, ["ls-files", "--full-name", "--stage", "-z", "--", ...pathspecs], opts);
  let commitOutput: string;
  try {
    await git(vaultRoot, ["add", "--", ...pathspecs], opts);
    commitOutput = await git(vaultRoot, ["commit", "--only", "-m", message, "--", ...pathspecs], opts);
  } catch (error) {
    await restoreIndex(topLevel, paths.map(file => file.name), snapshot);
    if (error instanceof ProcessError && error.reason === "1" &&
        /nothing to commit|no changes added to commit/i.test(error.stdout)) return null;
    throw error;
  }
  const match = /^\[[^\]]*\s([0-9a-f]{4,64})\]/m.exec(commitOutput);
  if (!match) return null;
  return git(vaultRoot, ["rev-parse", "--verify", "--end-of-options", `${match[1]}^{commit}`], opts);
}

export interface ExpectedVaultCommitFile {
  file: string;
  content: string;
}

export async function findVaultCommitBySyncId(
  vaultRoot: string, syncId: string, opts?: VaultGitOptions, expectedFiles?: ExpectedVaultCommitFile[]
): Promise<string | null> {
  if (!/^vs_[0-9a-f-]+$/i.test(syncId)) return null;
  const out = await git(vaultRoot, [
    "log", "-n", "50", "--fixed-strings", `--grep=Quiver-Sync: ${syncId}`, "--format=%H"
  ], opts);
  const sha = out.split(/\r?\n/).find(line => /^[0-9a-f]{40,64}$/i.test(line));
  if (!sha) return null;
  if (expectedFiles) {
    const topLevel = await gitRepoTopLevel(vaultRoot, opts);
    if (!topLevel) return null;
    const expected = new Map(gitPaths(topLevel, expectedFiles.map(e => e.file)).map((p, i) => [p.name, expectedFiles[i]!.content]));
    const committed = (await git(topLevel, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", sha], opts))
      .split("\0")
      .filter(Boolean);
    if (committed.length === 0 || committed.some(name => !expected.has(name))) return null;
    const pathspecs = committed.map(name => ":(top,literal)" + name);
    const treeOut = await git(topLevel, ["ls-tree", "-r", "-z", sha, "--", ...pathspecs], opts);
    const treeBlobs = new Map<string, string>();
    for (const record of treeOut.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const [, , hash] = record.slice(0, tab).split(" ");
      if (hash) treeBlobs.set(record.slice(tab + 1), hash);
    }
    for (const name of committed) {
      const { stdout } = await runProcess("git", ["hash-object", `--path=${name}`, "--stdin"], {
        cwd: topLevel, env: childEnv(), stdin: expected.get(name)!, timeoutMs: opts?.timeoutMs ?? 30_000, signal: opts?.signal
      });
      if (treeBlobs.get(name) !== stdout.trim()) return null;
    }
  }
  return sha;
}

export async function unstageMatchingCommitPaths(
  vaultRoot: string, commitSha: string, absFiles: string[], opts?: VaultGitOptions
): Promise<void> {
  if (!absFiles.length) return;
  const topLevel = await gitRepoTopLevel(vaultRoot, opts);
  if (!topLevel) return;
  const paths = gitPaths(topLevel, absFiles);
  const pathspecs = paths.map(file => file.pathspec);
  let treeOut: string;
  try {
    // Run at repo top-level so ls-tree emits repo-relative names matching ls-files --full-name.
    treeOut = await git(topLevel, ["ls-tree", "-r", "-z", commitSha, "--", ...pathspecs], opts);
  } catch {
    return;
  }
  const commitEntries = new Map<string, string>();
  for (const record of treeOut.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , hash] = record.slice(0, tab).split(" ");
    if (mode && hash) commitEntries.set(record.slice(tab + 1), `${mode}:${hash}`);
  }
  const gitDir = path.resolve(topLevel, await git(topLevel, ["rev-parse", "--git-dir"], opts));
  const indexPath = path.join(gitDir, "index");
  const lockPath = path.join(gitDir, "index.lock");
  let lockFd: number;
  try {
    lockFd = fs.openSync(lockPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
    throw err;
  }
  fs.closeSync(lockFd);
  const tmpIndex = path.join(gitDir, `.quiver-index-${randomUUID()}`);
  try {
    if (!fs.existsSync(indexPath)) return;
    fs.copyFileSync(indexPath, tmpIndex);
    const gitWithIndex = async (args: string[]) => {
      const { stdout } = await runProcess("git", ["-c", "core.quotePath=false", "-c", "color.ui=false", ...args], {
        cwd: topLevel, env: childEnv({ GIT_INDEX_FILE: tmpIndex }), timeoutMs: opts?.timeoutMs ?? 30_000, signal: opts?.signal
      });
      return stdout.trim();
    };
    const stageOut = await gitWithIndex(["ls-files", "--full-name", "--stage", "-z", "--", ...pathspecs]);
    const matching: string[] = [];
    for (const record of stageOut.split("\0").filter(Boolean)) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const [mode, hash, stage] = record.slice(0, tab).split(" ");
      const name = record.slice(tab + 1);
      if (stage === "0" && commitEntries.get(name) === `${mode}:${hash}`) {
        matching.push(":(top,literal)" + name);
      }
    }
    if (matching.length) {
      await gitWithIndex(["reset", "-q", "HEAD", "--", ...matching]);
      fs.renameSync(tmpIndex, indexPath);
    }
  } finally {
    fs.rmSync(tmpIndex, { force: true });
    fs.rmSync(lockPath, { force: true });
  }
}

export async function undoVaultCommit(
  vaultRoot: string, commitSha: string, absFiles: string[], opts?: VaultGitOptions
): Promise<{ resetCommit: boolean; notice: string | null }> {
  const topLevel = await gitRepoTopLevel(vaultRoot, opts);
  if (!topLevel) return { resetCommit: false, notice: null };
  let parent: string;
  try {
    parent = await git(vaultRoot, ["rev-parse", "--verify", "--quiet", `${commitSha}^1`], opts);
  } catch (error) {
    if (!(error instanceof ProcessError && error.reason === "1")) throw error;
    if (await git(vaultRoot, ["rev-parse", "--verify", "--end-of-options", `${commitSha}^{commit}`], opts) !== commitSha) {
      throw error;
    }
    return { resetCommit: false, notice: "Notes restored. The initial vault commit was kept." };
  }
  const newer = { resetCommit: false, notice: "Notes restored. Newer vault commits were kept." };
  const head = await git(vaultRoot, ["rev-parse", "HEAD"], opts);
  if (head !== commitSha) return newer;
  const pathspecs = gitPaths(topLevel, absFiles).map(file => file.pathspec);
  if (pathspecs.length && await git(vaultRoot, ["diff", "--cached", "--name-only", "-z", commitSha, "--", ...pathspecs], opts)) {
    return { resetCommit: false, notice: "Notes restored. Newer staged changes in Git were kept." };
  }
  try {
    await git(vaultRoot, ["update-ref", "-m", "quiver: undo vault sync", "HEAD", parent, commitSha], opts);
  } catch (error) {
    if (error instanceof ProcessError && /^\d+$/.test(error.reason) &&
        await git(vaultRoot, ["rev-parse", "HEAD"], opts) !== commitSha) return newer;
    throw error;
  }
  if (pathspecs.length) await git(vaultRoot, ["reset", "-q", "HEAD", "--", ...pathspecs], opts);
  return { resetCommit: true, notice: null };
}
