import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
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
  listSkills,
  parseSkillMd,
  readSkillDir,
  resolveCatalog,
  resolveCliHome,
  scrubSecretsAndPii,
  snapshotSkill,
  type CliSkillRoot,
  type DiscoveredSkill,
  type SkillPackage
} from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";

/** A skill as a launch uses it: `dir` is the frozen copy named by `hash`. */
export interface FrozenSkill {
  scope: SkillScope;
  name: string;
  hash: string;
  dir: string;
  body: string;
  files: string[];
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
const MAX_SKILL_MD = 64 * 1024;

const codedError = (code: "BAD_REQUEST" | "NOT_FOUND" | "CONFLICT", message: string) =>
  Object.assign(new Error(scrubSecretsAndPii(message).text), { code });

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const lstat = (target: string) => fs.lstatSync(target, { throwIfNoEntry: false });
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

/** Moves a real folder; across drives it is copied first, and the source goes only when the copy is whole. */
async function moveDir(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.promises.rename(from, to);
    return;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }
  try {
    await fs.promises.cp(from, to, { recursive: true, verbatimSymlinks: true });
  } catch (err: unknown) {
    await fs.promises.rm(to, { recursive: true, force: true });
    throw err;
  }
  try {
    // `rm` removes a link itself and never what it points to.
    await fs.promises.rm(from, { recursive: true });
  } catch (err: unknown) {
    await fs.promises.cp(to, from, { recursive: true, verbatimSymlinks: true });
    await fs.promises.rm(to, { recursive: true, force: true });
    throw err;
  }
}

/** Copies a checked package into `root/<name>`; nothing appears there unless the whole copy is right. */
async function copyPackage(source: string, pkg: SkillPackage, root: string): Promise<string> {
  const target = path.join(root, pkg.name);
  if (lstat(target)) throw codedError("CONFLICT", `A skill named ${pkg.name} already exists.`);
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
    await fs.promises.rename(staging, target);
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
    const cli = found.map(({ path: at, realPath, name, description, nativeAdapters, error }): CliSkill => {
      const choice = this.repo.skills.choice(realPath)?.choice ?? "pending";
      // A skill that was moved and is there again is a new one to decide about.
      return { path: at, realPath, name, description, nativeAdapters, choice: choice === "moved" ? "pending" : choice, error };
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
    return { skills, cli: [...cli, ...(await this.movedSkills(found))], warning: manyWarning(on.size) };
  }

  setEnabled(ref: SkillRef, workspaceId: string | null, enabled: boolean): void {
    if (ref.scope === "project") this.workspace(workspaceId);
    this.repo.skills.setEnabled(ref, workspaceId, enabled);
  }

  /** Writes the `SKILL.md` of a project or global skill, creating the skill if it is new. */
  save(ref: SkillRef, workspaceId: string | null, skillMd: string): Promise<void> {
    return this.exclusive(async () => {
      const { root, workspace } = this.writableRoot(ref, workspaceId);
      if (Buffer.byteLength(skillMd) > MAX_SKILL_MD) throw codedError("BAD_REQUEST", "SKILL.md is larger than 64 KB.");
      let parsed: { name: string };
      try {
        parsed = parseSkillMd(skillMd);
      } catch (err: unknown) {
        throw codedError("BAD_REQUEST", messageOf(err));
      }
      if (parsed.name !== ref.name) throw codedError("BAD_REQUEST", `The name in SKILL.md must stay ${ref.name}.`);

      const existing = (await this.scan(workspace, [])).find((s) => s.scope === ref.scope && s.name === ref.name);
      const dir = existing?.dir ?? path.join(root, ref.name);
      if (!existing && lstat(dir)) throw codedError("CONFLICT", `The folder ${ref.name} already holds another skill.`);
      const file = path.join(dir, "SKILL.md");
      if (isLink(dir) || isLink(file)) throw codedError("BAD_REQUEST", "This skill is a link to another place. Edit it there.");

      await fs.promises.mkdir(dir, { recursive: true });
      const staging = path.join(dir, `.${randomUUID()}.tmp`);
      try {
        await fs.promises.writeFile(staging, skillMd, { flag: "wx" });
        await fs.promises.rename(staging, file);
      } finally {
        await fs.promises.rm(staging, { force: true });
      }
      if (workspace) await this.trustDir(workspace.id, dir);
    });
  }

  remove(ref: SkillRef, workspaceId: string | null): Promise<void> {
    return this.exclusive(async () => {
      const { workspace } = this.writableRoot(ref, workspaceId);
      const skill = (await this.scan(workspace, [])).find((s) => s.scope === ref.scope && s.name === ref.name);
      if (!skill) throw codedError("NOT_FOUND", "Skill not found.");
      if (isLink(skill.dir)) await fs.promises.unlink(skill.dir);
      else await fs.promises.rm(skill.dir, { recursive: true });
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
          if (stat.size > MAX_SKILL_MD) throw new Error("SKILL.md is larger than 64 KB");
          single = await fs.promises.mkdtemp(path.join(this.dataDir, "skill-import-"));
          await fs.promises.copyFile(source, path.join(single, "SKILL.md"));
        }
        const from = single ?? source;
        let pkg: SkillPackage;
        try {
          pkg = await readSkillDir(from);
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

  /** Approves the project's skills as they are now; a later change asks again. */
  async trustProject(workspaceId: string): Promise<void> {
    const workspace = this.workspace(workspaceId);
    for (const skill of await this.scan(workspace, [])) {
      if (skill.scope === "project" && skill.error === null) this.repo.skills.trust(workspaceId, skill.name, skill.hash);
    }
  }

  choose(realPath: string, choice: "move" | "keep" | "ignore"): Promise<void> {
    return this.exclusive(async () => {
      // Only a folder that discovery found: the path comes from a request.
      const skill = (await this.discover()).find((s) => pathKey(s.realPath) === pathKey(realPath));
      if (!skill) throw codedError("NOT_FOUND", "Skill not found.");
      if (choice !== "move") {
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
      if (restore && lstat(realPath)) throw codedError("CONFLICT", "Something else is where the skill was. Move it away first.");
      if (!restore && !lstat(realPath)) throw codedError("CONFLICT", "The original folder or its backup is gone.");
      const missing: string[] = [];
      for (const link of links) {
        if (!lstat(link)) missing.push(link);
        else if (!isLink(link) || (await fs.promises.realpath(link).catch(() => "")) !== realPath) {
          throw codedError("CONFLICT", "Something else is where a link to the skill was. Move it away first.");
        }
      }
      const pkg = await readSkillDir(restore ? backupPath : realPath).catch(() => null);

      if (restore) await moveDir(backupPath, realPath);
      const made: string[] = [];
      try {
        for (const link of missing) {
          await makeLink(realPath, link);
          made.push(link);
        }
      } catch (err: unknown) {
        for (const link of made) await fs.promises.unlink(link);
        if (restore) await moveDir(realPath, backupPath);
        throw err;
      }
      // Quiver's copy goes, unless the user has changed it since.
      if (pkg) {
        const copy = path.join(this.globalRoot(), pkg.name);
        if (!isLink(copy) && (await readSkillDir(copy).catch(() => null))?.hash === pkg.hash) {
          await fs.promises.rm(copy, { recursive: true });
        }
      }
      this.repo.skills.setChoice(realPath, { choice: "pending", backupPath: null, links: [] });
    });
  }

  /** What a launch on this account is offered, frozen. A skill that cannot be frozen is left out. */
  async catalogFor(workspace: Workspace, membership: ProviderMembershipConfig): Promise<SkillCatalog> {
    const roots = this.roots();
    const found = (await this.discover(roots)).filter((s) => this.repo.skills.choice(s.realPath)?.choice === "keep");
    const codexHome = resolveCliHome(membership.codexHome ?? process.env.CODEX_HOME ?? path.join(this.home, ".codex"), this.home);
    const chosen = resolveCatalog(await this.scan(workspace, found), {
      disabled: this.repo.skills.disabledKeys(workspace.id),
      trusted: (name, hash) => this.repo.skills.isTrusted(workspace.id, name, hash),
      nativeRoots: roots
        .filter((r) => r.adapters.includes(membership.adapter) && (!r.codexHome || r.codexHome === codexHome))
        .map((r) => r.root)
    });
    const skills: FrozenSkill[] = [];
    const entries: { name: string; description: string; hash: string }[] = [];
    for (const skill of chosen) {
      try {
        skills.push(await this.freeze(skill));
        entries.push(skill);
      } catch {
        // It changed or broke since it was listed; the launch goes on without it.
      }
    }
    const snapshotRoot = this.snapshotRoot();
    const { text, omitted } = catalogBlock(entries, snapshotRoot);
    return { skills, snapshotRoot, block: text, warning: manyWarning(omitted > 0 ? Infinity : skills.length) };
  }

  /** The skills the user chose, frozen. Any that cannot be used stops the request. */
  async resolve(refs: SkillRef[], workspace: Workspace): Promise<FrozenSkill[]> {
    if (!refs.length) return [];
    const listed = await this.scan(workspace, await this.discover());
    const unique = new Map(refs.map((ref) => [skillKey(ref), ref]));
    const skills: FrozenSkill[] = [];
    for (const [key, ref] of unique) {
      const skill = listed.find(
        (s) => skillKey(s) === key && s.error === null && (s.scope !== "cli" || this.repo.skills.choice(s.dir)?.choice === "keep")
      );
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

  private async move(skill: DiscoveredSkill): Promise<void> {
    const { realPath } = skill;
    for (const own of [this.dataDir, this.builtinDir]) {
      const real = await fs.promises.realpath(own).catch(() => own);
      if (isInside(real, realPath) || isInside(realPath, real)) {
        throw codedError("BAD_REQUEST", "This skill already belongs to Quiver.");
      }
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
    const links = skill.entries.filter(isLink);
    const backupPath = links.length < skill.entries.length
      ? path.join(this.dataDir, "skills-backup", `${pkg.name}-${randomUUID().slice(0, 8)}`)
      : null;

    const before = this.repo.skills.choice(realPath);
    const copy = await copyPackage(realPath, pkg, this.globalRoot());
    const removed: string[] = [];
    let moved = false;
    try {
      // Recorded first, so that a move that is cut off can still be undone.
      this.repo.skills.setChoice(realPath, { choice: "moved", backupPath, links });
      if (backupPath) {
        await moveDir(realPath, backupPath);
        moved = true;
      }
      for (const link of links) {
        if (!isLink(link)) continue;
        await fs.promises.unlink(link);
        removed.push(link);
      }
    } catch (err: unknown) {
      if (moved) await moveDir(backupPath!, realPath);
      for (const link of removed) await makeLink(realPath, link);
      this.repo.skills.setChoice(realPath, before ?? { choice: "pending", backupPath: null, links: [] });
      await fs.promises.rm(copy, { recursive: true, force: true });
      throw err;
    }
  }

  /** Skills that are no longer in any CLI folder because they were moved. */
  private async movedSkills(found: DiscoveredSkill[]): Promise<CliSkill[]> {
    const present = new Set(found.map((s) => pathKey(s.realPath)));
    const roots = this.roots();
    const gone = this.repo.skills
      .listChoices()
      .filter((c) => (c.backupPath || c.links.length) && !present.has(pathKey(c.realPath)));
    return Promise.all(
      gone.map(async ({ realPath, backupPath, links }): Promise<CliSkill> => {
        const paths = [realPath, ...links];
        const base = {
          path: links[0] ?? realPath,
          realPath,
          nativeAdapters: [...new Set(roots.filter((r) => paths.some((p) => path.dirname(p) === r.root)).flatMap((r) => r.adapters))],
          choice: "moved" as const
        };
        try {
          const { name, description } = await readSkillDir(backupPath ?? realPath);
          return { ...base, name, description: scrubSecretsAndPii(description).text, error: null };
        } catch (err: unknown) {
          return { ...base, name: path.basename(realPath), description: "", error: scrubSecretsAndPii(messageOf(err)).text };
        }
      })
    );
  }

  /** Every skill that can be listed; `cli` ones are those of `found` that the user keeps. */
  private scan(workspace: Workspace | null, found: DiscoveredSkill[]) {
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
    const snapshots = this.snapshotRoot();
    const dir = path.join(snapshots, skill.hash);
    let pkg = await readSkillDir(dir).catch(() => null);
    if (pkg?.hash !== skill.hash) {
      // An altered snapshot would otherwise be kept, since it already has the name.
      await fs.promises.rm(dir, { recursive: true, force: true });
      const made = await snapshotSkill(skill.dir, snapshots);
      // Approval was for this hash, so other content must not slip in.
      if (made.hash !== skill.hash) throw new Error(`The skill ${skill.name} changed. Try again.`);
      pkg = await readSkillDir(made.dir);
    }
    const { scope, name, hash } = skill;
    return { scope, name, hash, dir, body: pkg.body, files: pkg.files.map((file) => file.path) };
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

  private discover(roots = this.roots()): Promise<DiscoveredSkill[]> {
    return discoverCliSkills(roots);
  }

  private workspace(id: string | null): Workspace {
    const workspace = id ? this.repo.getWorkspace(id) : null;
    if (!workspace) throw codedError("NOT_FOUND", "Project not found.");
    return workspace;
  }

  private globalRoot(): string {
    return path.join(this.dataDir, "skills");
  }

  private snapshotRoot(): string {
    return path.join(this.dataDir, "skill-snapshots");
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
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }
}
