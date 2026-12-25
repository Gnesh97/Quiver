import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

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
const RESERVED = /^(con|nul|aux|prn|com[1-9]|lpt[1-9])$/i;
const MAX_DESCRIPTION = 1024;
const MAX_SKILL_MD = 64 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_FILES = 50;
const MAX_TOTAL = 1024 * 1024;
const MAX_DEPTH = 4;
const SCRIPT = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|exe|com|dll|msi|scr|vbs|wsf|hta|py|pyw|rb|pl|php|js|mjs|cjs|jsx|ts|mts|cts|tsx|jar)$/i;

export function parseSkillMd(text: string): { name: string; description: string; body: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) throw new Error("SKILL.md has no frontmatter block");
  let meta: unknown;
  try {
    // prettyErrors would quote the file in the message; a skill may hold a secret.
    meta = parse(match[1]!, { prettyErrors: false });
  } catch (err: unknown) {
    throw new Error("SKILL.md frontmatter is not valid YAML", { cause: err });
  }
  const { name, description } = (meta ?? {}) as { name?: unknown; description?: unknown };
  if (typeof name !== "string" || !NAME.test(name) || RESERVED.test(name)) {
    throw new Error("SKILL.md needs a name of lowercase letters, digits and hyphens (64 at most, not a Windows device name)");
  }
  const about = typeof description === "string" ? description.trim() : "";
  if (!about || about.length > MAX_DESCRIPTION) {
    throw new Error(`SKILL.md needs a description of 1 to ${MAX_DESCRIPTION} characters`);
  }
  return { name, description: about, body: normalized.slice(match[0].length).trim() };
}

/** A file or folder name that means the same thing on Windows as anywhere else. */
function isSafeSegment(segment: string): boolean {
  return segment !== ""
    && !/[<>:"/\\|?*\u0000-\u001f]/.test(segment)
    && !/[. ]$/.test(segment)
    && !RESERVED.test(segment.split(".")[0]!.trimEnd());
}

type LoadedFile = { path: string; content: Buffer };

/** The package's files, with every limit checked before the content is read. */
async function loadFiles(root: string): Promise<LoadedFile[]> {
  const files: LoadedFile[] = [];
  let total = 0;
  async function walk(parts: string[]): Promise<void> {
    for (const entry of await fs.promises.readdir(path.join(root, ...parts))) {
      const at = [...parts, entry];
      const rel = at.join("/");
      if (!isSafeSegment(entry)) throw new Error(`Unsafe file name in the skill: ${rel}`);
      if (at.length > MAX_DEPTH) throw new Error(`The skill is nested too deep: ${rel}`);
      const full = path.join(root, ...at);
      // lstat reports Windows junctions as links too.
      const stat = await fs.promises.lstat(full);
      if (stat.isSymbolicLink()) throw new Error(`A skill cannot contain a link: ${rel}`);
      if (stat.isDirectory()) {
        await walk(at);
        continue;
      }
      if (!stat.isFile()) throw new Error(`A skill can only contain files and folders: ${rel}`);
      if (files.length >= MAX_FILES) throw new Error(`A skill can have at most ${MAX_FILES} files`);
      const limit = rel === "SKILL.md" ? MAX_SKILL_MD : MAX_FILE;
      if (stat.size > limit) throw new Error(`${rel} is larger than ${limit / 1024} KB`);
      total += stat.size;
      if (total > MAX_TOTAL) throw new Error("A skill can be at most 1 MB");
      files.push({ path: rel, content: await fs.promises.readFile(full) });
    }
  }
  await walk([]);
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export async function readSkillDir(dir: string): Promise<SkillPackage> {
  const files = await loadFiles(dir);
  const main = files.find((file) => file.path === "SKILL.md");
  if (!main) throw new Error("The skill folder has no SKILL.md");
  const hash = createHash("sha256");
  // NUL and the length keep one (path, content) list from reading as another.
  for (const file of files) hash.update(`${file.path}\0${file.content.length}\0`).update(file.content);
  return {
    ...parseSkillMd(main.content.toString("utf8")),
    files: files.map((file) => ({ path: file.path, bytes: file.content.length })),
    hasScripts: files.some((file) => file.path.startsWith("scripts/") || SCRIPT.test(file.path)),
    hash: hash.digest("hex"),
  };
}

/** `relative` (with `/`) under `root`, or an Error if it could reach anything outside. */
export function resolveInside(root: string, relative: string): string {
  const segments = relative.split("/");
  // An empty segment covers "" and a leading "/"; the trailing-dot rule covers "." and "..".
  if (!segments.every(isSafeSegment)) throw new Error(`Not a safe path inside the skill: ${relative}`);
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
      throw new Error(`The path leaves the skill through a link: ${relative}`);
    }
  }
  return path.join(root, ...segments);
}

/** Freezes a skill under its content hash. An existing snapshot is left as it is. */
export async function snapshotSkill(dir: string, snapshotsDir: string): Promise<{ hash: string; dir: string }> {
  const files = await loadFiles(dir);
  await fs.promises.mkdir(snapshotsDir, { recursive: true });
  const staging = await fs.promises.mkdtemp(path.join(snapshotsDir, ".tmp-"));
  try {
    for (const file of files) {
      const target = path.join(staging, ...file.path.split("/"));
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, file.content);
    }
    // Hash the copy, so the folder name always matches what it holds.
    const { hash } = await readSkillDir(staging);
    const target = path.join(snapshotsDir, hash);
    if (!fs.existsSync(target)) {
      try {
        await fs.promises.rename(staging, target);
      } catch (err: unknown) {
        // Another launch froze the same content first.
        if (!fs.existsSync(target)) throw err;
      }
    }
    return { hash, dir: target };
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}
