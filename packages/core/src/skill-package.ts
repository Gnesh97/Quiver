import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { renameRetry } from "./rename-retry.js";

/** Reading and checking `SKILL.md` packages. Nothing inside a package is ever run. */

export type SkillFile = { path: string; bytes: number };

export type SkillPackage = {
  name: string;
  description: string;
  body: string;
  /** Every file, `SKILL.md` included; paths are relative and use `/`. */
  files: SkillFile[];
  hasScripts: boolean;
  hash: string;
};

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = /^(con|nul|aux|prn|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i;
const MAX_DESCRIPTION = 1024;
/** Sizes in bytes; `depth` counts path segments. */
export const SKILL_LIMITS = { skillMd: 256 * 1024, file: 5 * 1024 * 1024, files: 500, total: 20 * 1024 * 1024, depth: 10 } as const;
const MAX_ENTRIES = 1000;
const SCRIPT = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|exe|com|dll|msi|msc|scr|lnk|reg|vbs|vbe|jse|wsf|wsh|hta|py|pyw|rb|pl|php|js|mjs|cjs|jsx|ts|mts|cts|tsx|jar)$/i;
const SHEBANG = Buffer.from("#!");

export function parseSkillMd(text: string): { name: string; description: string; body: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) throw new Error("SKILL.md has no frontmatter block");
  let meta: unknown;
  try {
    // Errors and warnings would quote the file, and a skill may hold a secret.
    meta = parse(match[1]!, { logLevel: "error", prettyErrors: false });
  } catch {
    throw new Error("SKILL.md frontmatter is not valid YAML");
  }
  const { name, description } = (meta ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== "string" || !NAME.test(name) || RESERVED.test(name)) {
    throw new Error("SKILL.md needs a name of lowercase letters, digits and hyphens (64 at most, not a Windows device name)");
  }
  const about = typeof description === "string" ? description.trim() : "";
  if (!about || about.length > MAX_DESCRIPTION) {
    throw new Error(`SKILL.md needs a description of 1 to ${MAX_DESCRIPTION} characters`);
  }
  // A NUL in an argument makes every CLI launch throw; YAML can write one as "\0".
  if (normalized.includes("\0") || about.includes("\0")) throw new Error("SKILL.md cannot contain a NUL character");
  return { name, description: about, body: normalized.slice(match[0].length).trim() };
}

/** A limit as a message names it. */
export const limitText = (bytes: number): string => (bytes < 1024 * 1024 ? `${bytes / 1024} KB` : `${bytes / (1024 * 1024)} MB`);

/** A file or folder name that means the same thing on Windows as anywhere else. */
function isSafeSegment(segment: string): boolean {
  return segment !== ""
    && !/[<>:"/\\|?*\u0000-\u001f\u0085\u2028\u2029]/.test(segment)
    && !/[. ]$/.test(segment)
    && !RESERVED.test(segment.split(".")[0]!.trimEnd());
}

type LoadedFile = { path: string; content: Buffer; executable: boolean };

/** For a new file; the umask takes away what others may not do. Windows has no execute bit. */
export const fileMode = (executable: boolean): number => (executable ? 0o777 : 0o666);

/** A zero means the platform did not report the value, so there is nothing to compare. */
function sameId(a: bigint, b: bigint): boolean {
  return a === 0n || b === 0n || a === b;
}

/** Windows can report a 64-bit volume serial for a path and its low 32 bits for a handle. */
function deviceId(dev: bigint): bigint {
  return process.platform === "win32" ? BigInt.asUintN(32, dev) : dev;
}

/**
 * The content of the file that `seen` describes, `limit + 1` bytes at most. The folder can change
 * while it is read, so the open handle is checked too: same file, still at its own place.
 */
async function readChecked(full: string, real: string, rel: string, seen: fs.BigIntStats, limit: number): Promise<Buffer> {
  const changed = () => new Error(`${JSON.stringify(rel)} changed while the skill was read`);
  // No link is followed and a pipe cannot block; Windows has neither flag.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.promises.open(full, flags).catch((err: NodeJS.ErrnoException) => {
    throw err.code === "ELOOP" ? changed() : err;
  });
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameId(deviceId(stat.dev), deviceId(seen.dev)) || !sameId(stat.ino, seen.ino)) throw changed();
    if ((await fs.promises.realpath(full)) !== real) throw changed();
    // Read in pieces: the limit is far above what most files hold, and the file can grow.
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= limit) {
      const chunk = Buffer.alloc(Math.min(limit + 1 - length, 64 * 1024));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
    }
    return Buffer.concat(chunks, length);
  } finally {
    await handle.close();
  }
}

/** The package's files. Nothing over a limit is kept. */
async function loadFiles(root: string): Promise<LoadedFile[]> {
  const files: LoadedFile[] = [];
  let total = 0;
  let seen = 0;
  const realRoot = await fs.promises.realpath(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    // What the user sees for a broken link: the system's message would be a path and a system call.
    throw new Error("This skill folder was not found. If it is a link, the folder it points to was moved or deleted.");
  });
  async function walk(parts: string[]): Promise<void> {
    const names: string[] = [];
    const lower = new Set<string>();
    for await (const { name } of await fs.promises.opendir(path.join(root, ...parts))) {
      if (++seen > MAX_ENTRIES) throw new Error(`A skill can have at most ${MAX_ENTRIES} files and folders`);
      if (lower.has(name.toLowerCase())) {
        throw new Error(`Two names in the skill differ only in case: ${JSON.stringify([...parts, name].join("/"))}`);
      }
      lower.add(name.toLowerCase());
      names.push(name);
    }
    for (const entry of names.sort()) {
      const at = [...parts, entry];
      const rel = at.join("/");
      const shown = JSON.stringify(rel);
      if (!isSafeSegment(entry)) throw new Error(`Unsafe file name in the skill: ${shown}`);
      if (at.length > SKILL_LIMITS.depth) throw new Error(`The skill is nested too deep: ${shown}`);
      const full = path.join(root, ...at);
      // lstat reports Windows junctions as links too.
      const stat = await fs.promises.lstat(full, { bigint: true });
      if (stat.isSymbolicLink()) throw new Error(`A skill cannot contain a link: ${shown}`);
      if (stat.isDirectory()) {
        // Claude Code loads `.claude/skills` from every folder it may read, and other CLIs have such folders too.
        if (entry.startsWith(".")) throw new Error(`A skill cannot contain a folder whose name starts with a dot: ${shown}`);
        await walk(at);
        continue;
      }
      if (!stat.isFile()) throw new Error(`A skill can only contain files and folders: ${shown}`);
      if (files.length >= SKILL_LIMITS.files) throw new Error(`A skill can have at most ${SKILL_LIMITS.files} files`);
      const limit = rel === "SKILL.md" ? SKILL_LIMITS.skillMd : SKILL_LIMITS.file;
      const content = await readChecked(full, path.join(realRoot, ...at), rel, stat, limit);
      if (content.length > limit) throw new Error(`${shown} is larger than ${limitText(limit)}`);
      total += content.length;
      if (total > SKILL_LIMITS.total) throw new Error(`A skill can be at most ${limitText(SKILL_LIMITS.total)}`);
      files.push({ path: rel, content, executable: (stat.mode & 0o111n) !== 0n });
    }
  }
  await walk([]);
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function hashFiles(files: LoadedFile[]): string {
  const hash = createHash("sha256");
  // NUL and the length keep one (path, content) list from reading as another.
  for (const file of files) hash.update(`${file.path}\0${file.content.length}\0`).update(file.content);
  return hash.digest("hex");
}

export async function readSkillDir(dir: string): Promise<SkillPackage> {
  return (await loadSkillDir(dir)).pkg;
}

/** As `readSkillDir`, with the content that its hash was made from. */
export async function loadSkillDir(dir: string): Promise<{ pkg: SkillPackage; contents: Map<string, Buffer> }> {
  const files = await loadFiles(dir);
  const main = files.find((file) => file.path === "SKILL.md");
  if (!main) throw new Error("The skill folder has no SKILL.md");
  const pkg = {
    ...parseSkillMd(main.content.toString("utf8")),
    files: files.map((file) => ({ path: file.path, bytes: file.content.length })),
    hasScripts: files.some((file) => /^scripts\//i.test(file.path) || SCRIPT.test(file.path) ||
      file.content.subarray(0, 2).equals(SHEBANG)),
    hash: hashFiles(files),
  };
  return { pkg, contents: new Map(files.map((file) => [file.path, file.content])) };
}

/** `relative` (with `/`) under `root`, or an Error if it could reach anything outside. */
export function resolveInside(root: string, relative: string): string {
  const segments = relative.split("/");
  // An empty segment covers "" and a leading "/"; the trailing-dot rule covers "." and "..".
  if (!segments.every(isSafeSegment)) throw new Error(`Not a safe path inside the skill: ${JSON.stringify(relative)}`);
  const realRoot = fs.realpathSync.native(root);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isSymbolicLink()) continue;
    // A dangling link throws here, which is the answer we want.
    const rel = path.relative(realRoot, fs.realpathSync.native(current));
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`The path leaves the skill through a link: ${JSON.stringify(relative)}`);
    }
  }
  return path.join(root, ...segments);
}

/** A real folder, not a link, that holds exactly the content `hash` names. */
async function isSnapshot(dir: string, hash: string): Promise<boolean> {
  const stat = await fs.promises.lstat(dir).catch(() => null);
  if (!stat?.isDirectory()) return false;
  return (await readSkillDir(dir).catch(() => null))?.hash === hash;
}

/** Freezes a skill under its content hash. A snapshot that still matches its name is left as it is. */
export async function snapshotSkill(dir: string, snapshotsDir: string): Promise<{ hash: string; dir: string }> {
  const files = await loadFiles(dir);
  const hash = hashFiles(files);
  await fs.promises.mkdir(snapshotsDir, { recursive: true });
  const staging = await fs.promises.mkdtemp(path.join(snapshotsDir, ".tmp-"));
  const aside = `${staging}.old`;
  try {
    for (const file of files) {
      const target = path.join(staging, ...file.path.split("/"));
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, file.content, { flag: "wx", mode: fileMode(file.executable) });
    }
    if ((await readSkillDir(staging)).hash !== hash) throw new Error("The snapshot copy differs from the skill");
    const target = path.join(snapshotsDir, hash);
    if (!(await isSnapshot(target, hash))) {
      try {
        if (fs.lstatSync(target, { throwIfNoEntry: false })) await renameRetry(target, aside);
        await renameRetry(staging, target);
      } catch (err: unknown) {
        // Another launch froze the same content first.
        if (!(await isSnapshot(target, hash))) throw err;
      }
    }
    return { hash, dir: target };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
    await fs.promises.rm(aside, { recursive: true, force: true });
  }
}
