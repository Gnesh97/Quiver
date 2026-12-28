import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SkillNameSchema,
  SkillRefSchema,
  skillKey,
  type CliSkill,
  type ProviderMembershipConfig,
  type SkillRef,
  type SkillScope,
  type SkillSummary,
  type Workspace
} from "@acp/shared";
import {
  catalogBlock,
  cliSkillRoots,
  discoverCliSkills,
  hiddenInSkill,
  listSkills,
  loadSkillDir,
  locateCliSkills,
  limitText,
  parseSkillMd,
  readSkillDir,
  SKILL_LIMITS,
  renameRetry,
  resolveCatalog,
  resolveCliHome,
  scrubSecretsAndPii,
  skillCost,
  snapshotSkill,
  type CliSkillRoot,
  type DiscoveredSkill,
  type LocatedSkill,
  type SkillPackage
} from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import type { SkillPin } from "../db/skill-db.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";

/** A skill as a launch uses it: `dir` is the frozen copy named by `hash`. */
export interface FrozenSkill {
  scope: SkillScope;
  name: string;
  hash: string;
  dir: string;
  body: string;
  files: string[];
  /** As in `SkillSummary`: what it takes of the prompt when it is chosen. */
  cost: number;
}

export interface SkillList {
  skills: SkillSummary[];
  cli: CliSkill[];
  warning: string | null;
}

export interface SkillCatalog {
  skills: FrozenSkill[];
  snapshotRoot: string;
  block: string;
  warning: string | null;
}

const MAX_ENABLED = 20;
const MAX_SKILL_MD = SKILL_LIMITS.skillMd;
const GONE = "This skill was removed or renamed since you opened it. Copy your text before you close this window.";

export const codedError = (code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT", message: string) =>
  Object.assign(new Error(scrubSecretsAndPii(message).text), { code });

/** Names the exact text of one `SKILL.md`, also of a broken skill. */
const versionOf = (file: Buffer): string => createHash("sha256").update(file).digest("hex");

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Whether every line of `before` that is shown with something hidden is still there as it was. A line of a key counts too. */
function keepsHidden(before: string, after: string): boolean {
  const lines = (text: string) => text.split(/\r?\n/);
  const [shown, kept] = [new Set(lines(scrubSecretsAndPii(before).text)), new Set(lines(after))];
  return lines(before).every((line) => shown.has(line) || kept.has(line));
}

// A part of the path can be a plain file (ENOTDIR on Linux): then there is nothing there.
const lstat = (target: string) => {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw err;
  }
};
const isLink = (target: string): boolean => lstat(target)?.isSymbolicLink() ?? false;

const pathKey = (target: string): string => (process.platform === "win32" ? target.toLowerCase() : target);

function isInside(parent: string, target: string): boolean {
  const rel = path.relative(parent, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function manyWarning(count: number): string | null {
  return count > MAX_ENABLED ? "Many skills are on. Turn some off to leave more room for your task." : null;
}

async function makeLink(target: string, at: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(at), { recursive: true });
  await fs.promises.symlink(target, at, process.platform === "win32" ? "junction" : "dir");
}

const suffix = (): string => randomUUID().slice(0, 8);

const realpathOr = (target: string): Promise<string> => fs.promises.realpath(target).catch(() => target);

/** Where an entry really is, without following the entry itself: its folder can be a link too. */
async function physical(entry: string): Promise<string> {
  return path.join(await realpathOr(path.dirname(entry)), path.basename(entry));
}

/** One path per real link: two CLI folders can be the same folder. */
async function uniqueLinks(links: string[]): Promise<Map<string, string>> {
  const unique = new Map<string, string>();
  for (const link of links) {
    const key = pathKey(await physical(link));
    if (!unique.has(key)) unique.set(key, link);
  }
  return unique;
}

/** Whether `link` ends at `target`, also when `target` is away. `known` are links that are put back with it. */
async function leadsTo(link: string, target: string, known: Map<string, string>): Promise<boolean> {
  const real = await fs.promises.realpath(link).catch(() => null);
  if (real !== null) return pathKey(real) === pathKey(target);
  let at = link;
  for (let hops = 0; hops < 40 && isLink(at); hops++) {
    const to = (await fs.promises.readlink(at)).replace(/^\\\\\?\\/, "");
    at = await physical(path.resolve(await realpathOr(path.dirname(at)), to));
    if (pathKey(at) === pathKey(target) || (at !== link && known.has(pathKey(at)))) return true;
  }
  return false;
}

/** Whether `dir` holds nothing that `whole` does not have: what a removal or a copy that was cut off leaves. */
async function isPartOf(dir: string, whole: string): Promise<boolean> {
  try {
    if (!lstat(dir)?.isDirectory() || !lstat(whole)?.isDirectory()) return false;
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const [a, b] = [path.join(dir, entry.name), path.join(whole, entry.name)];
      if (entry.isDirectory()) {
        if (!(await isPartOf(a, b))) return false;
        continue;
      }
      const [part, full] = [lstat(a), lstat(b)];
      if (!part?.isFile() || !full?.isFile() || part.size > full.size) return false;
      const content = await fs.promises.readFile(a);
      if (!content.equals((await fs.promises.readFile(b)).subarray(0, content.length))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts a whole folder at `to`, which must be free. True when it was renamed; false when it is on
 * another drive and was copied, so that `from` is still there. On an error `from` is untouched.
 */
async function placeDir(from: string, to: string): Promise<boolean> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  try {
    await renameRetry(from, to);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }
  // A dot name, so that no CLI takes a copy that was cut off for a skill.
  const partial = path.join(path.dirname(to), `.${path.basename(to)}.partial-${suffix()}`);
  try {
    await fs.promises.cp(from, partial, { recursive: true, verbatimSymlinks: true });
    await renameRetry(partial, to);
    return false;
  } catch (err: unknown) {
    await removeLeftover(partial);
    throw err;
  }
}

/** Removes a copy that is no longer needed. What cannot be removed only takes up space. */
async function removeLeftover(dir: string): Promise<void> {
  await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** Takes a folder out of its root in one step, so that a removal that fails cannot leave half a skill there. */
async function takeOut(dir: string): Promise<string> {
  const out = path.join(path.dirname(dir), `.removed-${suffix()}`);
  await renameRetry(dir, out);
  return out;
}

/** A skill that a new one takes the place of, moved aside: names the new skill and the folder it was in. */
const REPLACED = /^\.replaced-[0-9a-f]{8}\.([a-z0-9-]+)\.(.+)$/;

/**
 * The skill to change. Two folders can hold the same name; then `folder` says which one, and without it the one
 * that is called like the skill is meant. `folder` comes from a request, so it only picks from what is listed.
 */
function pickOwn(listed: SkillSummary[], ref: SkillRef, folder?: string): SkillSummary | undefined {
  const same = listed.filter((s) => s.scope === ref.scope && s.name === ref.name);
  if (folder !== undefined) return same.find((s) => path.basename(s.dir) === folder);
  if (same.length < 2) return same[0];
  const named = same.find((s) => path.basename(s.dir) === ref.name);
  if (!named) {
    throw codedError("CONFLICT", `More than one folder holds a skill named ${ref.name}. Rename or remove one of them first.`);
  }
  return named;
}

/**
 * Copies a checked package into `root/<name>`; nothing appears there unless the whole copy is right.
 * `old` is the skill it takes the place of, which stays when the copy fails.
 */
async function copyPackage(source: string, pkg: SkillPackage, root: string, old?: string): Promise<string> {
  const target = path.join(root, pkg.name);
  if (lstat(target) && (!old || pathKey(old) !== pathKey(target))) throw codedError("CONFLICT", `A skill named ${pkg.name} already exists.`);
  await fs.promises.mkdir(root, { recursive: true });
  const staging = await fs.promises.mkdtemp(path.join(root, ".tmp-"));
  try {
    for (const file of pkg.files) {
      const to = path.join(staging, ...file.path.split("/"));
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(path.join(source, ...file.path.split("/")), to);
    }
    if ((await readSkillDir(staging)).hash !== pkg.hash) {
      throw codedError("CONFLICT", "The skill changed while it was copied. Try again.");
    }
    // Not `takeOut`: the name leads `restoreReplaced` back when the daemon stops before the new skill is in place.
    const out = old ? path.join(root, `.replaced-${suffix()}.${pkg.name}.${path.basename(old)}`) : null;
    if (out) await renameRetry(old!, out);
    try {
      await renameRetry(staging, target);
    } catch (err: unknown) {
      if (out) await renameRetry(out, old!);
      throw err;
    }
    // `rm` removes a link itself and never what it points to.
    if (out) await takeOut(out).then(removeLeftover, () => {}); // What cannot be moved now is set aside at the next start.
    return target;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

/** The skills Quiver keeps, the ones the CLIs have, and what a launch is offered. */
export class SkillService {
  private readonly repo: DaemonRepository;
  private readonly providerPool: ProviderPool;
  private readonly dataDir: string;
  private readonly builtinDir: string;
  private readonly home: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(deps: { repo: DaemonRepository; providerPool: ProviderPool; dataDir: string; builtinDir: string; home: string }) {
    this.repo = deps.repo;
    this.providerPool = deps.providerPool;
    this.dataDir = deps.dataDir;
    this.builtinDir = deps.builtinDir;
    this.home = deps.home;
  }

  async list(workspaceId: string | null): Promise<SkillList> {
    const workspace = workspaceId ? this.workspace(workspaceId) : null;
    const found = await this.discover();
    const { unfinished, links } = await this.unfinishedMoves(found);
    const shown = found.filter(
      // A link that a move did not get to remove belongs to that move, not to a skill of its own.
      (s) => !unfinished.has(s.realPath) && !(s.error !== null && isLink(s.path) && links.has(pathKey(s.path)))
    );
    const cli = shown.map(({ path: at, realPath, name, description, nativeAdapters, error, hash }): CliSkill => {
      const choice = this.repo.skills.choice(realPath)?.choice ?? "pending";
      // A skill that was moved and is there again is a new one to decide about.
      return { path: at, realPath, name, description, nativeAdapters, choice: choice === "moved" ? "pending" : choice, error, hash };
    });
    const listed = await this.scan(workspace, found);
    const disabled = this.repo.skills.disabledKeys(workspaceId);
    const skills = listed.map(({ scope, name, description, dir, hash, cost, hasScripts, files, error }): SkillSummary => ({
      scope,
      name,
      description,
      dir,
      hash,
      enabled: !disabled.has(skillKey({ scope, name })),
      trusted: scope !== "project" || (error === null && this.repo.skills.isTrusted(workspace!.id, name, hash)),
      cost,
      hasScripts,
      files,
      error
    }));
    const on = new Set(skills.filter((s) => s.enabled && s.trusted && s.error === null).map((s) => s.name));
    return { skills, cli: [...cli, ...(await this.movedSkills(shown))], warning: manyWarning(on.size) };
  }

  /** The `SKILL.md` text of a listed skill, with secrets masked, the hash of the whole skill it was read from, and the `version` that `save` checks. */
  async readSkillMd(
    ref: { scope: SkillScope; name: string }, workspaceId: string | null, folder?: string
  ): Promise<{ skillMd: string; hash: string; version: string }> {
    const workspace = workspaceId ? this.workspace(workspaceId) : null;
    const listed = await this.scan(workspace, ref.scope === "cli" ? await locateCliSkills(this.roots()) : []);
    const found = listed.find(
      (s) => s.scope === ref.scope && s.name === ref.name && (folder === undefined || path.basename(s.dir) === folder)
    );
    const file = found ? path.join(found.dir, "SKILL.md") : null;
    const stat = file ? lstat(file) : undefined;
    if (!found || !file || !stat) throw codedError("NOT_FOUND", "Skill not found.");
    // A repository can commit a link, which must not show what is outside of it.
    if (isLink(found.dir) || !stat.isFile()) {
      throw codedError("BAD_REQUEST", "This skill is a link to another place. Open it there.");
    }
    if (stat.size > MAX_SKILL_MD) throw codedError("BAD_REQUEST", `SKILL.md is larger than ${limitText(MAX_SKILL_MD)}.`);
    // From the same bytes, so that an approval names what was read. A broken skill has no hash and cannot be approved.
    const loaded = await loadSkillDir(found.dir).catch(() => null);
    const text = loaded?.contents.get("SKILL.md") ?? (await fs.promises.readFile(file));
    return { skillMd: scrubSecretsAndPii(text.toString("utf8")).text, hash: loaded?.pkg.hash ?? "", version: versionOf(text) };
  }

  setEnabled(ref: SkillRef, workspaceId: string | null, enabled: boolean): void {
    if (ref.scope === "project") this.workspace(workspaceId);
    this.repo.skills.setEnabled(ref, workspaceId, enabled);
  }

  /** Writes the `SKILL.md` of a project or global skill, creating the skill if it is new. */
  save(
    ref: SkillRef, workspaceId: string | null, skillMd: string,
    { folder, version }: { folder?: string | undefined; version?: string | undefined } = {}
  ): Promise<void> {
    return this.exclusive(async () => {
      const { root, workspace } = this.writableRoot(ref, workspaceId);
      if (Buffer.byteLength(skillMd) > MAX_SKILL_MD) throw codedError("BAD_REQUEST", `SKILL.md is larger than ${limitText(MAX_SKILL_MD)}.`);
      let parsed: { name: string };
      try {
        parsed = parseSkillMd(skillMd);
      } catch (err: unknown) {
        throw codedError("BAD_REQUEST", messageOf(err));
      }
      if (parsed.name !== ref.name) throw codedError("BAD_REQUEST", `The name in SKILL.md must stay ${ref.name}.`);

      const existing = pickOwn(await this.scan(workspace, []), ref, folder);
      if (!existing && (folder ?? version) !== undefined) throw codedError("CONFLICT", GONE);
      const dir = existing?.dir ?? path.join(root, ref.name);
      if (!existing && lstat(dir)) throw codedError("CONFLICT", `The folder ${ref.name} already holds another skill.`);
      const file = path.join(dir, "SKILL.md");
      if (isLink(dir) || isLink(file)) throw codedError("BAD_REQUEST", "This skill is a link to another place. Edit it there.");

      // The text shown in the app has secrets masked; saving it must not replace the real ones.
      const before = existing && lstat(file) ? await fs.promises.readFile(file) : Buffer.alloc(0);
      if (version !== undefined && versionOf(before) !== version) {
        throw codedError("CONFLICT", "This skill changed on disk since you opened it. Copy your text, then close this window and open the skill again.");
      }
      if (!keepsHidden(before.toString("utf8"), skillMd)) {
        throw codedError("BAD_REQUEST", "This SKILL.md holds hidden values. Edit the file itself to keep them.");
      }

      // An edit must not approve the other files of a skill that the user has not allowed.
      const trusted = !existing || (workspace !== null && this.repo.skills.isTrusted(workspace.id, existing.name, existing.hash));
      await fs.promises.mkdir(dir, { recursive: true });
      const staging = path.join(dir, `.${randomUUID()}.tmp`);
      try {
        await fs.promises.writeFile(staging, skillMd, { flag: "wx" });
        await renameRetry(staging, file);
      } finally {
        await fs.promises.rm(staging, { force: true });
      }
      if (workspace && trusted) await this.trustDir(workspace.id, dir);
    });
  }

  remove(ref: SkillRef, workspaceId: string | null, folder?: string): Promise<void> {
    return this.exclusive(async () => {
      const { workspace } = this.writableRoot(ref, workspaceId);
      const skill = pickOwn(await this.scan(workspace, []), ref, folder);
      if (!skill) throw codedError("NOT_FOUND", "Skill not found.");
      if (isLink(skill.dir)) await fs.promises.unlink(skill.dir);
      else await fs.promises.rm(await takeOut(skill.dir), { recursive: true });
    });
  }

  /** Adds a skill folder, or a single `SKILL.md`, that the user picked. */
  importPath(source: string, scope: "project" | "global", workspaceId: string | null): Promise<SkillRef> {
    return this.exclusive(async () => {
      const workspace = scope === "project" ? this.workspace(workspaceId) : null;
      const root = workspace ? this.projectRoot(workspace) : this.globalRoot();
      let single: string | null = null;
      try {
        const stat = await fs.promises.stat(source);
        if (stat.isFile()) {
          if (stat.size > MAX_SKILL_MD) throw new Error(`SKILL.md is larger than ${limitText(MAX_SKILL_MD)}`);
          single = await fs.promises.mkdtemp(path.join(this.dataDir, "skill-import-"));
          await fs.promises.copyFile(source, path.join(single, "SKILL.md"));
        }
        const from = single ?? source;
        let pkg: SkillPackage;
        try {
          const loaded = await loadSkillDir(from);
          pkg = loaded.pkg;
          // The project would list it as broken.
          const hidden = workspace && hiddenInSkill(pkg.description, loaded.contents);
          if (hidden) throw new Error(`${hidden} Remove it first.`);
        } catch (err: unknown) {
          throw codedError("BAD_REQUEST", messageOf(err));
        }
        if ((await this.scan(workspace, [])).some((s) => s.scope === scope && s.name === pkg.name)) {
          throw codedError("CONFLICT", `A skill named ${pkg.name} already exists.`);
        }
        await copyPackage(from, pkg, root);
        if (workspace) this.repo.skills.trust(workspace.id, pkg.name, pkg.hash);
        return { scope, name: pkg.name };
      } catch (err: unknown) {
        if ((err as { code?: string }).code === "CONFLICT") throw err;
        throw codedError("BAD_REQUEST", messageOf(err));
      } finally {
        if (single) await fs.promises.rm(single, { recursive: true, force: true });
      }
    });
  }

  /**
   * Puts downloaded files in place, if they are still the ones that `hash` names. The caller holds `exclusive`,
   * so that its own record of the install and this belong together.
   */
  async placeDownload(
    source: string, hash: string, scope: "project" | "global", workspaceId: string | null, replace: boolean
  ): Promise<SkillRef> {
    const workspace = scope === "project" ? this.workspace(workspaceId) : null;
    const root = workspace ? this.projectRoot(workspace) : this.globalRoot();
    const pkg = await readSkillDir(source).catch(() => null);
    if (pkg?.hash !== hash || !SkillNameSchema.safeParse(pkg.name).success) {
      throw codedError("CONFLICT", "The downloaded files are gone or have changed. Dismiss this request and add the link again.");
    }
    const ref: SkillRef = { scope, name: pkg.name };
    const existing = pickOwn(await this.scan(workspace, []), ref);
    // The same content is there already when an earlier approval was cut off.
    if (existing?.hash !== hash) {
      // Any folder in the root is listed, also one that only holds the user's own files. Of a link, only the link goes.
      if (existing && !isLink(existing.dir) && !lstat(path.join(existing.dir, "SKILL.md"))) {
        throw codedError("CONFLICT", `The folder ${pkg.name} is not a skill, as it has no SKILL.md. Move or rename it first.`);
      }
      if (existing && !replace) {
        throw Object.assign(codedError("CONFLICT", `A skill named ${pkg.name} already exists.`), { exists: true });
      }
      await copyPackage(source, pkg, root, existing?.dir);
    }
    if (workspace) this.repo.skills.trust(workspace.id, pkg.name, hash);
    return ref;
  }

  /** For the start of the daemon: puts back what a replacement that was cut off had moved aside. Never throws. */
  restoreReplaced(): Promise<void> {
    return this.exclusive(async () => {
      const projects = this.repo.listWorkspaces().map((workspace) => () => this.projectRoot(workspace));
      for (const rootOf of [() => this.globalRoot(), ...projects]) {
        let root: string;
        try {
          root = rootOf();
        } catch {
          continue; // It is a link, or cannot be read.
        }
        for (const name of await fs.promises.readdir(root).catch(() => [])) {
          const [, placed, folder] = REPLACED.exec(name) ?? [];
          if (!placed || !folder) continue;
          const [out, old] = [path.join(root, name), path.join(root, folder)];
          try {
            if (!lstat(path.join(root, placed)) && !lstat(old)) await renameRetry(out, old);
            // The new skill, or something the user made since, is there: the old one is kept, but out of the way.
            else if (isLink(out)) await fs.promises.unlink(out);
            else if (!(await placeDir(out, path.join(this.backupRoot(), `${folder}-${suffix()}`)))) await removeLeftover(out);
          } catch (err: unknown) {
            console.error(`[acp-daemon] the replaced skill in ${out} could not be put back:`, err);
          }
        }
      }
    });
  }

  /** Approves what the user was shown, where it is still the same; a later change asks again. */
  async trustProject(workspaceId: string, shown: { name: string; hash: string }[]): Promise<void> {
    const workspace = this.workspace(workspaceId);
    for (const skill of await this.scan(workspace, [])) {
      const seen = shown.some((s) => s.name === skill.name && s.hash === skill.hash);
      if (skill.scope === "project" && skill.error === null && seen) this.repo.skills.trust(workspaceId, skill.name, skill.hash);
    }
  }

  choose(realPath: string, choice: "move" | "keep" | "ignore"): Promise<void> {
    return this.exclusive(async () => {
      // Only a folder that discovery found: the path comes from a request.
      const skill = (await this.discover()).find((s) => pathKey(s.realPath) === pathKey(realPath));
      if (!skill) throw codedError("NOT_FOUND", "Skill not found.");
      if (choice !== "move") {
        if ((await this.unfinishedMoves([skill])).unfinished.size) {
          throw codedError("CONFLICT", "Moving this skill did not finish. Undo the move first.");
        }
        this.repo.skills.setChoice(skill.realPath, { choice });
        return;
      }
      await this.move(skill);
    });
  }

  undoMove(realPath: string): Promise<void> {
    return this.exclusive(async () => {
      const record = this.repo.skills.choice(realPath);
      const { backupPath, links } = record ?? { backupPath: null, links: [] };
      if (!backupPath && !links.length) throw codedError("NOT_FOUND", "There is nothing to undo for this skill.");
      // A backup that is gone with the folder in place means the move never happened.
      const restore = backupPath !== null && lstat(backupPath) !== undefined;
      const inPlace = lstat(realPath) !== undefined;
      if (restore && inPlace && !(await isPartOf(realPath, backupPath))) {
        throw codedError("CONFLICT", "Something else is where the skill was. Move it away first.");
      }
      if (!restore && !inPlace) throw codedError("CONFLICT", "The original folder or its backup is gone.");
      const unique = await uniqueLinks(links);
      for (const link of unique.values()) {
        if (lstat(link) && !(await leadsTo(link, realPath, unique))) {
          throw codedError("CONFLICT", "Something else is where a link to the skill was. Move it away first.");
        }
      }
      const pkg = await readSkillDir(restore ? backupPath : realPath).catch(() => null);

      // What is left of the original is set aside and never deleted.
      const aside = restore && inPlace
        ? path.join(path.dirname(realPath), `.${path.basename(realPath)}.partial-${suffix()}`)
        : null;
      if (aside) await renameRetry(realPath, aside);
      const made: string[] = [];
      let placed = false;
      let renamed = false;
      try {
        if (restore) {
          renamed = await placeDir(backupPath, realPath);
          placed = true;
        }
        for (const link of unique.values()) {
          if (lstat(link)) continue;
          await makeLink(realPath, link);
          made.push(link);
        }
      } catch (err: unknown) {
        // The record stays, so whatever cannot be put back here can still be undone later.
        for (const link of made) await fs.promises.unlink(link).catch(() => {});
        if (renamed) await renameRetry(realPath, backupPath!).catch(() => {});
        else if (placed) await removeLeftover(realPath);
        if (aside && !lstat(realPath)) await renameRetry(aside, realPath).catch(() => {});
        throw err;
      }
      // Quiver's copy goes, unless the user has changed it since.
      if (pkg) await this.dropCopy(pkg, realPath).catch(() => {}); // The original is back; a copy that stays is harmless.
      this.repo.skills.setChoice(realPath, { choice: "pending", backupPath: null, links: [] });
      if (placed && !renamed) await removeLeftover(backupPath!);
    });
  }

  /** Every folder that holds skills or their copies. No CLI may write there: it would leave instructions for later runs. */
  async readOnlyPaths(): Promise<string[]> {
    const roots = this.roots();
    // A CLI folder, and a skill in it, can be a link to somewhere else.
    const real = await Promise.all(roots.map((r) => realpathOr(r.root)));
    const skills = (await locateCliSkills(roots)).map((s) => s.realPath);
    const ours = [this.globalRoot(), this.snapshotRoot(), this.backupRoot(), this.stagingRoot(), this.builtinDir, ...roots.map((r) => r.root)];
    // A link to a folder that holds the data folder would stop every task from editing its own worktree.
    const dataDir = await realpathOr(this.dataDir);
    const linked = [...real, ...skills].filter((target) => !isInside(target, dataDir));
    return [...new Set([...ours, ...linked])];
  }

  /**
   * What a launch on this account is offered, frozen. A skill that cannot be frozen is left out, and so
   * are the names of `chosen`, which the launch already has in full.
   */
  async catalogFor(
    workspace: Workspace,
    membership: Pick<ProviderMembershipConfig, "adapter" | "codexHome" | "claudeConfigDir">,
    chosen: { name: string }[] = []
  ): Promise<SkillCatalog> {
    const roots = this.roots();
    let profileHome: string | null = null;
    if (membership.adapter === "codex-cli") {
      profileHome = resolveCliHome(membership.codexHome ?? process.env.CODEX_HOME ?? path.join(this.home, ".codex"), this.home);
    } else if (membership.adapter === "claude-code") {
      profileHome = resolveCliHome(
        membership.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(this.home, ".claude"),
        this.home
      );
    }
    const nativeRoots = roots
      .filter((r) => r.adapters.includes(membership.adapter) &&
        (!r.profileHome || (profileHome !== null && pathKey(r.profileHome) === pathKey(profileHome))))
      .map((r) => r.root);
    const offered = (await this.usable(workspace, roots, nativeRoots)).filter((skill) => !chosen.some((c) => c.name === skill.name));
    const skills: FrozenSkill[] = [];
    const entries: { name: string; description: string; hash: string }[] = [];
    const leftOut: string[] = [];
    for (const skill of offered) {
      try {
        skills.push(await this.freeze(skill));
        entries.push(skill);
      } catch {
        // It changed, broke or could not be copied; the launch goes on without it.
        leftOut.push(skill.name);
      }
    }
    const snapshotRoot = this.snapshotRoot();
    const { text, omitted } = catalogBlock(entries, snapshotRoot);
    const warnings = [
      leftOut.length ? `Left out, as they could not be copied: ${leftOut.join(", ")}.` : null,
      manyWarning(omitted > 0 ? Infinity : skills.length)
    ].filter(Boolean);
    return { skills, snapshotRoot, block: text, warning: warnings.join(" ") || null };
  }

  /** The skills the user chose, frozen. Any that cannot be used stops the request. */
  async resolve(refs: SkillRef[], workspace: Workspace): Promise<FrozenSkill[]> {
    if (!refs.length) return [];
    const listed = await this.scan(workspace, await locateCliSkills(this.roots()));
    // One skill per name, the last one chosen: get_skill goes by name.
    const unique = new Map(refs.map((ref) => [ref.name, ref]));
    const skills: FrozenSkill[] = [];
    for (const ref of unique.values()) {
      const key = skillKey(ref);
      const found = listed.filter(
        (s) => skillKey(s) === key && s.error === null && (s.scope !== "cli" || this.repo.skills.choice(s.dir)?.choice === "keep")
      );
      // Two folders can declare one name, and only one of them may be allowed: that is the one meant.
      const skill = found.find((s) => s.scope !== "project" || this.repo.skills.isTrusted(workspace.id, s.name, s.hash)) ?? found[0];
      if (!skill) throw codedError("BAD_REQUEST", `The skill ${ref.name} is not available.`);
      if (skill.scope === "project" && !this.repo.skills.isTrusted(workspace.id, skill.name, skill.hash)) {
        throw codedError("BAD_REQUEST", `Allow this project's skills before you use ${ref.name}.`);
      }
      try {
        skills.push(await this.freeze(skill));
      } catch (err: unknown) {
        throw codedError("BAD_REQUEST", messageOf(err));
      }
    }
    return skills;
  }

  /**
   * The skills a task or run holds, read from their frozen copies. A copy that is gone or was changed is made
   * again when the original still has that content; otherwise the skill is `lost`. Never throws.
   */
  async pinned(pins: SkillPin[], workspace: Workspace): Promise<{ skills: FrozenSkill[]; lost: string[] }> {
    const skills: FrozenSkill[] = [];
    const lost: string[] = [];
    for (const pin of pins) {
      try {
        const pkg = await this.frozenCopy(pin.hash);
        const source = pkg ? null : (await this.scan(workspace, await locateCliSkills(this.roots())))
          .find((s) => skillKey(s) === skillKey(pin) && s.hash === pin.hash);
        if (pkg) skills.push(this.frozen(pin, pkg));
        else if (source) skills.push(await this.freeze(source));
        else lost.push(pin.name);
      } catch {
        lost.push(pin.name);
      }
    }
    return { skills, lost };
  }

  /** Which skill each name means in this project, whatever CLI is to read it. */
  async named(names: string[], workspace: Workspace): Promise<SkillRef[]> {
    const usable = await this.usable(workspace, this.roots(), []);
    return names.map((name) => {
      const skill = usable.find((s) => s.name === name);
      if (!skill) throw codedError("BAD_REQUEST", `The skill ${name} is not available.`);
      return { scope: skill.scope, name };
    });
  }

  private async usable(workspace: Workspace, roots: CliSkillRoot[], nativeRoots: string[]): Promise<SkillSummary[]> {
    return resolveCatalog(await this.scan(workspace, await locateCliSkills(roots)), {
      disabled: this.repo.skills.disabledKeys(workspace.id),
      trusted: (name, hash) => this.repo.skills.isTrusted(workspace.id, name, hash),
      nativeRoots
    });
  }

  private async move(skill: DiscoveredSkill): Promise<void> {
    const { realPath } = skill;
    for (const own of [this.dataDir, this.builtinDir, this.globalRoot(), this.backupRoot()]) {
      const real = await fs.promises.realpath(own).catch(() => own);
      if (isInside(real, realPath) || isInside(realPath, real)) {
        throw codedError("BAD_REQUEST", "This skill already belongs to Quiver.");
      }
    }
    const before = this.repo.skills.choice(realPath);
    if (before?.backupPath && lstat(before.backupPath)) {
      throw codedError(
        "CONFLICT",
        `An earlier move of this skill still has its backup in ${before.backupPath}. Undo that move or put the backup elsewhere first.`
      );
    }
    let pkg: SkillPackage;
    try {
      pkg = await readSkillDir(realPath);
    } catch (err: unknown) {
      throw codedError("BAD_REQUEST", messageOf(err));
    }
    if ((await this.scan(null, [])).some((s) => s.scope === "global" && s.name === pkg.name)) {
      throw codedError("CONFLICT", `A skill named ${pkg.name} already exists.`);
    }
    // A link is only ever removed; the folder moves only if a CLI folder really holds it.
    const links = [...(await uniqueLinks(skill.entries.filter(isLink))).values()];
    const backupPath = skill.entries.some((entry) => !isLink(entry))
      ? path.join(this.backupRoot(), `${pkg.name}-${suffix()}`)
      : null;
    // Links of an earlier move that were never put back stay known.
    const recorded = [...(await uniqueLinks([...links, ...(before?.links ?? [])])).values()];

    const copy = await copyPackage(realPath, pkg, this.globalRoot());
    const removed: string[] = [];
    let backedUp = false;
    try {
      // Recorded first, so that a move that is cut off can still be undone.
      this.repo.skills.setChoice(realPath, { choice: "moved", backupPath, links: recorded });
      if (backupPath) {
        const renamed = await placeDir(realPath, backupPath);
        backedUp = true;
        // `rm` removes a link itself and never what it points to.
        if (!renamed) await fs.promises.rm(realPath, { recursive: true });
      }
      for (const link of links) {
        if (!isLink(link)) continue;
        await fs.promises.unlink(link);
        removed.push(link);
      }
    } catch (err: unknown) {
      try {
        if (backedUp) await this.putBack(backupPath!, realPath, pkg.hash);
        for (const link of removed) await makeLink(realPath, link);
      } catch {
        // Nothing is deleted now: the record leads Undo to the backup, and Quiver's copy stays too.
        throw codedError(
          "CONFLICT",
          `The skill was only partly moved and could not be put back. All its files are in ${copy}. Close the programs that use it, then undo the move.`
        );
      }
      this.repo.skills.setChoice(realPath, before ?? { choice: "pending", backupPath: null, links: [] });
      await removeLeftover(copy);
      throw err;
    }
  }

  /** Makes the original whole again from its backup, which goes only once that is certain. */
  private async putBack(backupPath: string, realPath: string, hash: string): Promise<void> {
    // Only what is missing is copied: a file that is still there must not be cut short.
    if (lstat(realPath)) await fs.promises.cp(backupPath, realPath, { recursive: true, verbatimSymlinks: true, force: false });
    else await placeDir(backupPath, realPath);
    if ((await readSkillDir(realPath)).hash !== hash) throw new Error("The skill is not whole");
    await removeLeftover(backupPath);
  }

  /** Removes Quiver's copy of a skill that is back in its place, unless it changed or is that very folder. */
  private async dropCopy(pkg: SkillPackage, restored: string): Promise<void> {
    const copy = path.join(this.globalRoot(), pkg.name);
    if (!lstat(copy) || isLink(copy)) return;
    const [a, b] = (await Promise.all([copy, restored].map((dir) => fs.promises.realpath(dir)))).map(pathKey) as [string, string];
    if (isInside(a, b) || isInside(b, a)) return;
    if ((await readSkillDir(copy).catch(() => null))?.hash !== pkg.hash) return;
    await removeLeftover(await takeOut(copy));
  }

  /** The moves that were cut off with the skill still in place, and every link that a move recorded. */
  private async unfinishedMoves(found: DiscoveredSkill[]): Promise<{ unfinished: Set<string>; links: Set<string> }> {
    const unfinished = new Set<string>();
    for (const { realPath } of found) {
      const record = this.repo.skills.choice(realPath);
      if (record?.choice !== "moved") continue;
      const { backupPath, links } = record;
      const open = backupPath
        ? !lstat(backupPath) || (await isPartOf(realPath, backupPath))
        : links.some((link) => lstat(link));
      if (open) unfinished.add(realPath);
    }
    const moved = this.repo.skills.listChoices().filter((c) => c.choice === "moved");
    return { unfinished, links: new Set(moved.flatMap((c) => c.links).map(pathKey)) };
  }

  /** Skills that are no longer in any CLI folder because they were moved. */
  private async movedSkills(found: DiscoveredSkill[]): Promise<CliSkill[]> {
    const present = new Set(found.map((s) => pathKey(s.realPath)));
    const roots = await Promise.all(this.roots().map(async (r) => ({ ...r, real: pathKey(await realpathOr(r.root)) })));
    const gone = this.repo.skills
      .listChoices()
      .filter((c) => (c.backupPath || c.links.length) && !present.has(pathKey(c.realPath)));
    return Promise.all(
      gone.map(async ({ realPath, backupPath, links }): Promise<CliSkill> => {
        // A CLI folder can itself be a link, so real folders are compared.
        const folders = new Set(await Promise.all([realPath, ...links].map(async (p) => pathKey(await realpathOr(path.dirname(p))))));
        const base = {
          path: links[0] ?? realPath,
          realPath,
          nativeAdapters: [...new Set(roots.filter((r) => folders.has(r.real)).flatMap((r) => r.adapters))],
          choice: "moved" as const
        };
        try {
          const { name, description, hash } = await readSkillDir(backupPath && lstat(backupPath) ? backupPath : realPath);
          return { ...base, name, description: scrubSecretsAndPii(description).text, hash, error: null };
        } catch (err: unknown) {
          return { ...base, name: path.basename(realPath), description: "", error: scrubSecretsAndPii(messageOf(err)).text };
        }
      })
    );
  }

  /** Every skill that can be listed; `cli` ones are those of `found` that the user keeps. */
  private scan(workspace: Workspace | null, found: LocatedSkill[]) {
    return listSkills({
      builtin: this.builtinDir,
      global: this.globalRoot(),
      // A linked folder is not read, and must not stop the launch either.
      project: workspace && !this.projectIsLinked(workspace) ? this.projectRoot(workspace) : null,
      cli: found
        .filter((s) => this.repo.skills.choice(s.realPath)?.choice === "keep")
        .map((s) => ({ dir: s.realPath, roots: s.roots, choice: "keep" as const }))
    });
  }

  private async freeze(skill: SkillSummary): Promise<FrozenSkill> {
    let pkg = await this.frozenCopy(skill.hash);
    if (!pkg) {
      // This also replaces an altered snapshot, in one step: another run may be reading it.
      const made = await snapshotSkill(skill.dir, this.snapshotRoot());
      // Approval was for this hash, so other content must not slip in.
      if (made.hash !== skill.hash) throw new Error(`The skill ${skill.name} changed. Try again.`);
      pkg = await readSkillDir(made.dir);
    }
    return this.frozen(skill, pkg);
  }

  /** The frozen copy with this hash, or null when it is missing or holds something else. */
  private async frozenCopy(hash: string): Promise<SkillPackage | null> {
    const pkg = await readSkillDir(path.join(this.snapshotRoot(), hash)).catch(() => null);
    return pkg?.hash === hash ? pkg : null;
  }

  private frozen({ scope, name, hash }: SkillPin, { body, files: all }: SkillPackage): FrozenSkill {
    const files = all.map((file) => file.path);
    return { scope, name, hash, dir: path.join(this.snapshotRoot(), hash), cost: skillCost(name, body, files), body, files };
  }

  private async trustDir(workspaceId: string, dir: string): Promise<void> {
    const pkg = await readSkillDir(dir).catch(() => null);
    if (pkg) this.repo.skills.trust(workspaceId, pkg.name, pkg.hash);
  }

  private roots(): CliSkillRoot[] {
    const memberships = this.providerPool
      .listStates()
      .map((state) => this.providerPool.getMembership(state.membershipId))
      .filter((m) => m !== null);
    return cliSkillRoots(memberships, this.home, process.env);
  }

  private discover(): Promise<DiscoveredSkill[]> {
    return discoverCliSkills(this.roots());
  }

  private workspace(id: string | null): Workspace {
    const workspace = id ? this.repo.getWorkspace(id) : null;
    if (!workspace) throw codedError("NOT_FOUND", "Project not found.");
    return workspace;
  }

  private globalRoot(): string {
    return path.join(this.dataDir, "skills");
  }

  private backupRoot(): string {
    return path.join(this.dataDir, "skills-backup");
  }

  private snapshotRoot(): string {
    return path.join(this.dataDir, "skill-snapshots");
  }

  /** Where downloaded skills wait for the user's approval. */
  stagingRoot(): string {
    return path.join(this.dataDir, "skill-staging");
  }

  private projectIsLinked(workspace: Workspace): boolean {
    return [".quiver", path.join(".quiver", "skills")].some((part) => isLink(path.join(workspace.rootPath, part)));
  }

  /** A repository can commit a link here, which must not redirect what Quiver writes. */
  private projectRoot(workspace: Workspace): string {
    if (this.projectIsLinked(workspace)) {
      throw codedError("BAD_REQUEST", "The project's .quiver/skills folder is a link. Replace it with a folder.");
    }
    return path.join(workspace.rootPath, ".quiver", "skills");
  }

  private writableRoot(ref: SkillRef, workspaceId: string | null): { root: string; workspace: Workspace | null } {
    if (!SkillRefSchema.safeParse(ref).success) throw codedError("BAD_REQUEST", "Not a valid skill name.");
    if (ref.scope === "global") return { root: this.globalRoot(), workspace: null };
    if (ref.scope !== "project") throw codedError("BAD_REQUEST", "Quiver cannot change this skill. It is read only.");
    const workspace = this.workspace(workspaceId);
    return { root: this.projectRoot(workspace), workspace };
  }

  /** One change to the folders at a time: two at once could both pass the same check. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }
}
