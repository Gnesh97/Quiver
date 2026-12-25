import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderMembershipConfig } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import { SkillService } from "./skill-service.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const md = (name: string, body = `Body of ${name}`) => `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`;

function skill(dir: string, name = path.basename(dir), body?: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), md(name, body));
  return dir;
}

function link(target: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
}

const isLink = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

function setup() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-svc-")));
  tmpDirs.push(base);
  const home = path.join(base, "home");
  const dataDir = path.join(base, "data");
  const builtinDir = path.join(base, "builtin");
  const root = path.join(base, "repo");
  for (const dir of [home, dataDir, builtinDir, root]) fs.mkdirSync(dir);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  databases.push(db);
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "demo", rootPath: root });
  const claude = { id: "c", adapter: "claude-code" } as ProviderMembershipConfig;
  const codex = { id: "x", adapter: "codex-cli" } as ProviderMembershipConfig;
  const providerPool = {
    listStates: () => [{ membershipId: "c" }, { membershipId: "x" }],
    getMembership: (id: string) => (id === "c" ? claude : codex)
  } as unknown as ProviderPool;
  const service = new SkillService({ repo, providerPool, dataDir, builtinDir, home });
  const project = path.join(root, ".quiver", "skills");
  return { base, home, dataDir, builtinDir, root, project, repo, workspace, service, claude, codex };
}

const ref = (scope: "project" | "global" | "cli" | "builtin", name: string) => ({ scope, name });

describe("SkillService", () => {
  it("moves a skill and can put it back", async () => {
    const f = setup();
    const source = skill(path.join(f.home, ".claude/skills/mine"));
    fs.mkdirSync(path.join(source, "references"));
    fs.writeFileSync(path.join(source, "references", "a.md"), "ref");

    await f.service.choose(source, "move");

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(f.dataDir, "skills/mine/references/a.md"), "utf8")).toBe("ref");
    expect(fs.readdirSync(path.join(f.dataDir, "skills-backup"))).toHaveLength(1);
    const moved = await f.service.list(f.workspace.id);
    expect(moved.cli).toMatchObject([{ realPath: source, name: "mine", choice: "moved", nativeAdapters: ["claude-code"] }]);

    await f.service.undoMove(source);

    expect(fs.readFileSync(path.join(source, "references", "a.md"), "utf8")).toBe("ref");
    expect(fs.existsSync(path.join(f.dataDir, "skills/mine"))).toBe(false);
    expect(fs.readdirSync(path.join(f.dataDir, "skills-backup"))).toHaveLength(0);
    expect((await f.service.list(f.workspace.id)).cli).toMatchObject([{ choice: "pending" }]);
    await expect(f.service.undoMove(source)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("moving a linked skill removes the link and keeps the target's other files", async () => {
    const f = setup();
    const outside = skill(path.join(f.base, "dotfiles/linked"));
    fs.writeFileSync(path.join(f.base, "dotfiles", "keep.txt"), "keep");
    const entry = path.join(f.home, ".claude/skills/linked");
    link(outside, entry);

    await f.service.choose(outside, "move");

    expect(isLink(entry)).toBe(false);
    expect(fs.existsSync(entry)).toBe(false);
    expect(fs.readdirSync(outside)).toEqual(["SKILL.md"]);
    expect(fs.readFileSync(path.join(f.base, "dotfiles", "keep.txt"), "utf8")).toBe("keep");

    await f.service.undoMove(outside);
    expect(isLink(entry)).toBe(true);
    expect(fs.realpathSync.native(entry)).toBe(outside);
  });

  it("moves a skill shared by two CLIs and restores the folder and the link", async () => {
    const f = setup();
    const real = skill(path.join(f.home, ".agents/skills/shared"));
    const entry = path.join(f.home, ".claude/skills/shared");
    link(real, entry);

    await f.service.choose(real, "move");
    expect(isLink(entry)).toBe(false);
    expect(fs.existsSync(real)).toBe(false);

    await f.service.undoMove(real);
    expect(isLink(real)).toBe(false);
    expect(isLink(entry)).toBe(true);
    expect(fs.realpathSync.native(entry)).toBe(real);
  });

  it("keeps the source when the copy is invalid", async () => {
    const f = setup();
    const source = skill(path.join(f.home, ".claude/skills/bad"));
    fs.writeFileSync(path.join(f.base, "secret.txt"), "s");
    fs.symlinkSync(path.join(f.base, "secret.txt"), path.join(source, "leak"), "file");
    const entry = path.join(f.home, ".agents/skills/linked-bad");
    link(source, entry);

    await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(fs.existsSync(path.join(source, "SKILL.md"))).toBe(true);
    expect(isLink(entry)).toBe(true);
    expect(fs.existsSync(path.join(f.dataDir, "skills/bad"))).toBe(false);
    expect(f.repo.skills.choice(source)).toBeNull();
  });

  it("only takes a folder that discovery found", async () => {
    const f = setup();
    const other = skill(path.join(f.base, "elsewhere"));
    await expect(f.service.choose(other, "move")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(fs.existsSync(other)).toBe(true);
  });

  it("refuses to overwrite a skill of the same name", async () => {
    const f = setup();
    skill(path.join(f.dataDir, "skills/mine"), "mine", "old");
    const source = skill(path.join(f.home, ".claude/skills/mine"), "mine", "new");

    await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(f.service.importPath(source, "global", null)).rejects.toMatchObject({ code: "CONFLICT" });

    expect(fs.existsSync(source)).toBe(true);
    expect(fs.readFileSync(path.join(f.dataDir, "skills/mine/SKILL.md"), "utf8")).toContain("old");
  });

  it("a changed project skill needs approval again", async () => {
    const f = setup();
    const dir = skill(path.join(f.project, "demo"));
    const find = async () => (await f.service.list(f.workspace.id)).skills.find((s) => s.name === "demo")!;

    expect((await find()).trusted).toBe(false);
    await expect(f.service.resolve([ref("project", "demo")], f.workspace)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await f.service.catalogFor(f.workspace, f.claude)).skills).toEqual([]);

    await f.service.trustProject(f.workspace.id);
    expect((await find()).trusted).toBe(true);
    expect(await f.service.resolve([ref("project", "demo")], f.workspace)).toHaveLength(1);

    fs.writeFileSync(path.join(dir, "SKILL.md"), md("demo", "pulled"));
    expect((await find()).trusted).toBe(false);
    expect((await f.service.catalogFor(f.workspace, f.claude)).block).toBe("");
  });

  it("saves and removes its own skills, but not built-in ones", async () => {
    const f = setup();
    skill(path.join(f.builtinDir, "bug-fix"));

    await f.service.save(ref("project", "demo"), f.workspace.id, md("demo"));
    await f.service.save(ref("global", "mine"), null, md("mine"));
    const listed = await f.service.list(f.workspace.id);
    expect(listed.skills.map((s) => `${s.scope}:${s.name}:${s.trusted}`)).toEqual(
      ["builtin:bug-fix:true", "project:demo:true", "global:mine:true"]
    );

    await expect(f.service.save(ref("builtin", "bug-fix"), null, md("bug-fix"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.service.remove(ref("builtin", "bug-fix"), null)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.service.save(ref("global", "mine"), null, md("other"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.service.save(ref("global", "mine"), null, "no frontmatter")).rejects.toMatchObject({ code: "BAD_REQUEST" });

    f.service.setEnabled(ref("global", "mine"), null, false);
    expect((await f.service.list(f.workspace.id)).skills.find((s) => s.name === "mine")!.enabled).toBe(false);

    await f.service.remove(ref("global", "mine"), null);
    await f.service.remove(ref("project", "demo"), f.workspace.id);
    expect((await f.service.list(f.workspace.id)).skills.map((s) => s.name)).toEqual(["bug-fix"]);
    await expect(f.service.remove(ref("global", "mine"), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("never writes or deletes through a link", async () => {
    const f = setup();
    const outside = skill(path.join(f.base, "outside/demo"));
    link(outside, path.join(f.project, "demo"));
    const before = fs.readFileSync(path.join(outside, "SKILL.md"), "utf8");

    await expect(f.service.save(ref("project", "demo"), f.workspace.id, md("demo", "x"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await f.service.remove(ref("project", "demo"), f.workspace.id);

    expect(isLink(path.join(f.project, "demo"))).toBe(false);
    expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf8")).toBe(before);

    fs.rmSync(path.join(f.root, ".quiver"), { recursive: true });
    link(path.join(f.base, "outside"), path.join(f.root, ".quiver"));
    await expect(f.service.save(ref("project", "new"), f.workspace.id, md("new"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fs.existsSync(path.join(f.base, "outside", "skills"))).toBe(false);
    expect((await f.service.catalogFor(f.workspace, f.claude)).skills).toEqual([]);
    expect((await f.service.list(f.workspace.id)).skills).toEqual([]);
  });

  it("imports a skill folder or a single SKILL.md and trusts it", async () => {
    const f = setup();
    const folder = skill(path.join(f.base, "src/some-folder"), "from-folder");
    fs.writeFileSync(path.join(folder, "notes.md"), "n");
    const single = skill(path.join(f.base, "src/other"), "from-file");

    await f.service.importPath(folder, "project", f.workspace.id);
    await f.service.importPath(path.join(single, "SKILL.md"), "global", null);

    expect(fs.existsSync(path.join(f.project, "from-folder/notes.md"))).toBe(true);
    expect(fs.readdirSync(path.join(f.dataDir, "skills"))).toEqual(["from-file"]);
    expect((await f.service.list(f.workspace.id)).skills.every((s) => s.trusted)).toBe(true);
    await expect(f.service.importPath(path.join(f.base, "nope"), "global", null)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("freezes what a launch is offered and leaves out what the CLI reads by itself", async () => {
    const f = setup();
    skill(path.join(f.dataDir, "skills/glob"));
    skill(path.join(f.builtinDir, "bi"));
    const kept = skill(path.join(f.home, ".claude/skills/kept"));
    skill(path.join(f.home, ".claude/skills/undecided"));
    skill(path.join(f.home, ".claude/skills/broken"), "NOT VALID");
    await f.service.choose(kept, "keep");

    const forClaude = await f.service.catalogFor(f.workspace, f.claude);
    const forCodex = await f.service.catalogFor(f.workspace, f.codex);

    expect(forClaude.skills.map((s) => s.name)).toEqual(["bi", "glob"]);
    expect(forCodex.skills.map((s) => s.name)).toEqual(["bi", "glob", "kept"]);
    expect(forClaude.snapshotRoot).toBe(path.join(f.dataDir, "skill-snapshots"));
    expect(forClaude.warning).toBeNull();
    expect(forClaude.block).toContain("- glob: About glob");
    const glob = forClaude.skills[1]!;
    expect(glob.dir).toBe(path.join(forClaude.snapshotRoot, glob.hash));
    expect(glob).toMatchObject({ scope: "global", body: "Body of glob", files: ["SKILL.md"] });

    // A snapshot that was altered is made again from the source.
    fs.writeFileSync(path.join(glob.dir, "SKILL.md"), md("glob", "altered"));
    const [again, ...rest] = await f.service.resolve([ref("global", "glob"), ref("global", "glob")], f.workspace);
    expect(rest).toEqual([]);
    expect(fs.readFileSync(path.join(again!.dir, "SKILL.md"), "utf8")).toContain("Body of glob");
    await expect(f.service.resolve([ref("global", "gone")], f.workspace)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("warns when more than 20 skills are on", async () => {
    const f = setup();
    for (let i = 0; i < 21; i++) skill(path.join(f.dataDir, `skills/s-${i}`));
    expect((await f.service.catalogFor(f.workspace, f.claude)).warning).toMatch(/Many skills are on/);
    expect((await f.service.list(f.workspace.id)).warning).toMatch(/Many skills are on/);
  });
});
