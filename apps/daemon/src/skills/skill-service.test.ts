import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderMembershipConfig } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import { SkillService } from "./skill-service.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (databases.length) databases.pop()!.close();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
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
    fs.mkdirSync(path.join(f.base, "secrets"));
    link(path.join(f.base, "secrets"), path.join(source, "leak"));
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

    await f.service.trustProject(f.workspace.id, [await find()]);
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

  it("never replaces a hidden value, also when the text shows fewer of them", async () => {
    const f = setup();
    const secret = "sk-1234567890abcdef123456";
    const key = "-----BEGIN PRIVATE KEY-----\r\nabc\r\n-----END PRIVATE KEY-----";
    const raw = md("mine", `literal [REDACTED_SECRET]\nkey ${secret}\nlast\n${key}`);
    const file = path.join(skill(path.join(f.dataDir, "skills/mine")), "SKILL.md");
    fs.writeFileSync(file, raw);
    const save = (text: string) => f.service.save(ref("global", "mine"), null, text);
    const { skillMd: shown } = await f.service.readSkillMd(ref("global", "mine"), null);

    const refused = [
      shown,
      shown.replace("literal [REDACTED_SECRET]\n", ""),
      shown.replace("literal [REDACTED_SECRET]\nkey [REDACTED_SECRET]\n", ""),
      raw.replace(key, "")
    ];
    for (const text of refused) await expect(save(text), text).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fs.readFileSync(file, "utf8")).toBe(raw);

    // With every hidden value still in it, the rest can change; an editor may also have changed the line ends.
    const edited = raw.replace("last", "edited").replaceAll("\r\n", "\n");
    await save(edited);
    expect(fs.readFileSync(file, "utf8")).toBe(edited);
  });

  it("reads no package to find the folders no CLI may write, and one that is not offered never for a launch", async () => {
    const f = setup();
    const kept = skill(path.join(f.home, ".claude/skills/kept"));
    const pending = skill(path.join(f.base, "dotfiles/pending"));
    link(pending, path.join(f.home, ".claude/skills/pending"));
    await f.service.choose(kept, "keep");
    const open = vi.spyOn(fs.promises, "open");
    const reads = (dir: string) => open.mock.calls.filter(([file]) => file === path.join(dir, "SKILL.md")).length;

    const paths = await f.service.readOnlyPaths();
    expect(paths).toEqual(expect.arrayContaining([kept, pending]));
    expect(open).not.toHaveBeenCalled();

    await f.service.catalogFor(f.workspace, f.codex);
    expect([reads(kept), reads(pending)]).toEqual([2, 0]); // Once to list it, once to freeze it.
    open.mockClear();
    await f.service.catalogFor(f.workspace, f.codex);
    expect([reads(kept), reads(pending)]).toEqual([1, 0]);
  });

  it("does not write-protect a linked target that holds the data folder", async () => {
    const f = setup();
    link(f.base, path.join(f.home, ".claude/skills/everything"));
    expect(await f.service.readOnlyPaths()).not.toContain(f.base);
  });

  it("still offers the other skills when .quiver is a plain file", async () => {
    const f = setup();
    skill(path.join(f.builtinDir, "bug-fix"));
    fs.writeFileSync(path.join(f.root, ".quiver"), "");
    const catalog = await f.service.catalogFor(f.workspace, f.codex);
    expect(JSON.stringify(catalog)).toContain("bug-fix");
  });

  it("uses the allowed one of two project skills with the same name", async () => {
    const f = setup();
    skill(path.join(f.project, "demo"), "demo", "first");
    skill(path.join(f.project, "demo-copy"), "demo", "second");
    const listed = (await f.service.list(f.workspace.id)).skills.filter((s) => s.name === "demo");
    const copy = listed.find((s) => path.basename(s.dir) === "demo-copy")!;
    await f.service.trustProject(f.workspace.id, [{ name: "demo", hash: copy.hash }]);
    const [chosen] = await f.service.resolve([ref("project", "demo")], f.workspace);
    expect(chosen!.hash).toBe(copy.hash);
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

  it("snapshots kept default Claude skills only for a different Claude profile", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    try {
      const f = setup();
      const kept = skill(path.join(f.home, ".claude/skills/kept"));
      await f.service.choose(kept, "keep");

      const standard = await f.service.catalogFor(f.workspace, f.claude);
      expect(standard.skills).toEqual([]);

      const custom = { ...f.claude, claudeConfigDir: path.join(f.home, "work-claude") };
      const catalog = await f.service.catalogFor(f.workspace, custom);
      expect(catalog.skills).toHaveLength(1);
      const frozen = catalog.skills[0]!;
      expect(frozen.name).toBe("kept");
      expect(frozen.dir).toBe(path.join(catalog.snapshotRoot, frozen.hash));
      expect(fs.readFileSync(path.join(frozen.dir, "SKILL.md"), "utf8")).toBe(md("kept"));
      expect(catalog.block).toContain("- kept: About kept");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("says which skills it left out because they could not be frozen", async () => {
    const f = setup();
    skill(path.join(f.dataDir, "skills/glob"));
    vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    const catalog = await f.service.catalogFor(f.workspace, f.claude);
    expect(catalog.skills).toEqual([]);
    expect(catalog.warning).toBe("Left out, as they could not be copied: glob.");
  });

  it("trusts only what was shown to the user", async () => {
    const f = setup();
    const dir = skill(path.join(f.project, "demo"));
    skill(path.join(f.project, "unseen"));
    const list = async () => (await f.service.list(f.workspace.id)).skills;
    const shown = (await list()).filter((s) => s.name === "demo");
    fs.writeFileSync(path.join(dir, "SKILL.md"), md("demo", "pulled meanwhile"));
    await f.service.trustProject(f.workspace.id, shown);
    expect((await list()).map((s) => s.trusted)).toEqual([false, false]);
    await f.service.trustProject(f.workspace.id, (await list()).filter((s) => s.name === "demo"));
    expect((await list()).map((s) => s.trusted)).toEqual([true, false]);
  });

  it("never allows a project skill that hides text", async () => {
    const f = setup();
    const dir = skill(path.join(f.project, "demo"));
    const { hash } = (await f.service.list(f.workspace.id)).skills[0]!;
    await f.service.trustProject(f.workspace.id, [{ name: "demo", hash }]);
    fs.writeFileSync(path.join(dir, "notes.md"), "one\ntwo\u{e0041}");
    const now = await f.service.readSkillMd(ref("project", "demo"), f.workspace.id);
    await f.service.trustProject(f.workspace.id, [{ name: "demo", hash: now.hash }, { name: "demo", hash: "" }]);
    const [listed] = (await f.service.list(f.workspace.id)).skills;
    expect(listed).toMatchObject({ trusted: false, error: expect.stringContaining('"notes.md" has a character that cannot be seen: U+E0041 on line 2') });

    const picked = skill(path.join(f.base, "src/picked"), "picked", "Body\u202e");
    await expect(f.service.importPath(picked, "project", f.workspace.id)).rejects.toThrow(/"SKILL\.md".*U\+202E on line 5/);
    expect(fs.existsSync(path.join(f.project, "picked"))).toBe(false);
  });

  it("warns when more than 20 skills are on", async () => {
    const f = setup();
    for (let i = 0; i < 21; i++) skill(path.join(f.dataDir, `skills/s-${i}`));
    expect((await f.service.catalogFor(f.workspace, f.claude)).warning).toMatch(/Many skills are on/);
    expect((await f.service.list(f.workspace.id)).warning).toMatch(/Many skills are on/);
  });

  describe("when a move or an undo goes wrong", () => {
    const fail = (code: string) => Object.assign(new Error(code), { code });
    const p = fs.promises;
    const real = { rename: p.rename, rm: p.rm, cp: p.cp, unlink: p.unlink, symlink: p.symlink };
    const under = (dir: string, target: unknown) => String(target).startsWith(dir);

    /** The data folder is on another drive. */
    const otherDrive = (dataDir: string) =>
      vi.spyOn(p, "rename").mockImplementation(async (from, to) => {
        if (under(dataDir, from) !== under(dataDir, to)) throw fail("EXDEV");
        return real.rename(from, to);
      });

    function big(f: ReturnType<typeof setup>): string {
      const source = skill(path.join(f.home, ".claude/skills/mine"));
      fs.writeFileSync(path.join(source, "a.md"), "aaaa");
      fs.writeFileSync(path.join(source, "b.md"), "bbbb");
      return source;
    }
    const files = (dir: string) => fs.readdirSync(dir).sort();
    const WHOLE = ["SKILL.md", "a.md", "b.md"];
    const store = (f: ReturnType<typeof setup>) => path.join(f.dataDir, "skills/mine");

    it("moves and undoes across drives through a partial copy", async () => {
      const f = setup();
      const source = big(f);
      const rename = otherDrive(f.dataDir);
      const cp = vi.spyOn(p, "cp");

      await f.service.choose(source, "move");
      const { backupPath } = f.repo.skills.choice(source)!;
      const partial = String(cp.mock.calls[0]![1]);
      expect(path.dirname(partial)).toBe(path.dirname(backupPath!));
      expect(path.basename(partial)).toMatch(new RegExp(`^\\.${path.basename(backupPath!)}\\.partial-\\w{8}$`));
      expect(rename).toHaveBeenCalledWith(partial, backupPath);
      expect(fs.existsSync(source)).toBe(false);

      await f.service.undoMove(source);
      expect(path.basename(String(cp.mock.calls[1]![1]))).toMatch(/^\.mine\.partial-\w{8}$/);
      expect(files(source)).toEqual(WHOLE);
      expect(files(path.dirname(source))).toEqual(["mine"]);
      expect(files(path.join(f.dataDir, "skills-backup"))).toEqual([]);
      expect(fs.existsSync(store(f))).toBe(false);
    });

    it("leaves the source alone when the copy to another drive fails", async () => {
      const f = setup();
      const source = big(f);
      otherDrive(f.dataDir);
      vi.spyOn(p, "cp").mockImplementation(async (_from, to) => {
        fs.mkdirSync(String(to), { recursive: true });
        fs.writeFileSync(path.join(String(to), "a.md"), "aa");
        throw fail("ENOSPC");
      });
      await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "ENOSPC" });
      expect(files(source)).toEqual(WHOLE);
      expect(files(path.join(f.dataDir, "skills-backup"))).toEqual([]);
      expect(fs.existsSync(store(f))).toBe(false);
      expect(f.repo.skills.choice(source)).toMatchObject({ choice: "pending", backupPath: null });
    });

    /** Deletes one file of the source and then fails, as an open file does on Windows. */
    const halfRemove = (source: string) =>
      vi.spyOn(p, "rm").mockImplementation(async (target, options) => {
        if (target !== source) return real.rm(target, options);
        fs.rmSync(path.join(source, "a.md"));
        throw fail("EBUSY");
      });

    it("fills the source up again when it cannot be removed", async () => {
      const f = setup();
      const source = big(f);
      otherDrive(f.dataDir);
      halfRemove(source);
      await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "EBUSY" });
      expect(files(source)).toEqual(WHOLE);
      expect(files(path.join(f.dataDir, "skills-backup"))).toEqual([]);
      expect(fs.existsSync(store(f))).toBe(false);
    });

    it("keeps every copy when the source is half gone, and undo restores it", async () => {
      const f = setup();
      const source = big(f);
      otherDrive(f.dataDir);
      halfRemove(source);
      vi.spyOn(p, "cp").mockImplementation(async (from, to, options) => {
        if (to === source) throw fail("EBUSY");
        return real.cp(from, to, options);
      });

      await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "CONFLICT" });

      const record = f.repo.skills.choice(source)!;
      expect(record.choice).toBe("moved");
      expect(files(record.backupPath!)).toEqual(WHOLE);
      expect(files(store(f))).toEqual(WHOLE);
      expect((await f.service.list(null)).cli).toMatchObject([{ realPath: source, name: "mine", choice: "moved", error: null }]);
      await expect(f.service.choose(source, "ignore")).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "CONFLICT" });

      await f.service.undoMove(source);
      expect(files(source)).toEqual(WHOLE);
      const aside = files(path.dirname(source)).filter((name) => name !== "mine");
      expect(aside).toHaveLength(1);
      expect(files(path.join(path.dirname(source), aside[0]!))).toEqual(["SKILL.md", "b.md"]);
      expect((await f.service.list(null)).cli).toMatchObject([{ choice: "pending" }]);
    });

    it("does not undo over something else that is in the way", async () => {
      const f = setup();
      const source = big(f);
      await f.service.choose(source, "move");
      skill(source, "mine", "a new version");
      await expect(f.service.undoMove(source)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(fs.readFileSync(path.join(source, "SKILL.md"), "utf8")).toContain("a new version");
      expect(files(f.repo.skills.choice(source)!.backupPath!)).toEqual(WHOLE);
    });

    it("reports an undo as done when Quiver's copy cannot be removed", async () => {
      const f = setup();
      const source = big(f);
      await f.service.choose(source, "move");
      vi.spyOn(p, "rename").mockImplementation(async (from, to) => {
        if (from === store(f)) throw fail("EIO");
        return real.rename(from, to);
      });
      await f.service.undoMove(source);
      expect(files(source)).toEqual(WHOLE);
      expect(f.repo.skills.choice(source)).toMatchObject({ choice: "pending", backupPath: null });
    });

    it("can undo again after an undo that failed on a link", async () => {
      for (const drive of ["same", "other"]) {
        const f = setup();
        const source = big(f);
        const entry = path.join(f.home, ".agents/skills/mine");
        link(source, entry);
        if (drive === "other") otherDrive(f.dataDir);
        await f.service.choose(source, "move");
        vi.spyOn(p, "symlink").mockRejectedValueOnce(fail("EPERM"));
        await expect(f.service.undoMove(source)).rejects.toMatchObject({ code: "EPERM" });
        expect(files(f.repo.skills.choice(source)!.backupPath!)).toEqual(WHOLE);
        expect(fs.existsSync(source)).toBe(false);
        await f.service.undoMove(source);
        expect(files(source)).toEqual(WHOLE);
        expect(fs.realpathSync.native(entry)).toBe(source);
        vi.restoreAllMocks();
      }
    });

    it("puts everything back when a link cannot be removed", async () => {
      const f = setup();
      const source = big(f);
      const entry = path.join(f.home, ".agents/skills/mine");
      link(source, entry);
      vi.spyOn(p, "unlink").mockRejectedValueOnce(fail("EBUSY"));
      await expect(f.service.choose(source, "move")).rejects.toMatchObject({ code: "EBUSY" });
      expect(files(source)).toEqual(WHOLE);
      expect(fs.realpathSync.native(entry)).toBe(source);
      expect(fs.existsSync(store(f))).toBe(false);
    });

    it("undoes a move that was cut off before the links were removed", async () => {
      const f = setup();
      const source = big(f);
      const entry = path.join(f.home, ".agents/skills/mine");
      const chained = path.join(f.home, ".gemini/skills/mine");
      link(source, entry);
      link(entry, chained);
      await f.service.choose(source, "move");
      link(source, entry);
      link(entry, chained);

      expect((await f.service.list(null)).cli).toMatchObject([{ realPath: source, choice: "moved" }]);
      await f.service.undoMove(source);
      expect(files(source)).toEqual(WHOLE);
      expect(fs.realpathSync.native(chained)).toBe(source);
    });

    it("undoes a move when two CLI folders are the same folder", async () => {
      const f = setup();
      const outside = skill(path.join(f.base, "dotfiles/linked"));
      const entry = path.join(f.home, ".agents/skills/linked");
      link(outside, entry);
      link(path.join(f.home, ".agents/skills"), path.join(f.home, ".claude/skills"));

      await f.service.choose(outside, "move");
      expect(f.repo.skills.choice(outside)!.links).toHaveLength(1);
      expect((await f.service.list(null)).cli[0]!.nativeAdapters.sort()).toEqual(["antigravity-cli", "claude-code", "codex-cli"]);
      // As an earlier version recorded it.
      f.repo.skills.setChoice(outside, { choice: "moved", links: [entry, path.join(f.home, ".claude/skills/linked")] });

      await f.service.undoMove(outside);
      expect(fs.realpathSync.native(entry)).toBe(outside);
      expect(f.repo.skills.choice(outside)).toMatchObject({ choice: "pending", links: [] });
    });

    it("reports the CLIs of a moved skill when their folder is a link", async () => {
      const f = setup();
      const source = skill(path.join(f.base, "dotfiles/mine"));
      link(path.join(f.base, "dotfiles"), path.join(f.home, ".claude/skills"));
      await f.service.choose(source, "move");
      expect((await f.service.list(null)).cli).toMatchObject([{ choice: "moved", nativeAdapters: ["claude-code"] }]);
    });

    it("undo never deletes the restored folder through Quiver's own folder", async () => {
      const f = setup();
      const source = big(f);
      await f.service.choose(source, "move");
      fs.rmSync(path.join(f.dataDir, "skills"), { recursive: true });
      link(path.dirname(source), path.join(f.dataDir, "skills"));
      await f.service.undoMove(source);
      expect(files(source)).toEqual(WHOLE);
    });

    it("keeps the backup of an earlier move when the skill is there again", async () => {
      const f = setup();
      const source = big(f);
      await f.service.choose(source, "move");
      const { backupPath } = f.repo.skills.choice(source)!;
      await f.service.remove(ref("global", "mine"), null);
      skill(source, "mine", "again");
      expect((await f.service.list(null)).cli).toMatchObject([{ choice: "pending" }]);

      await expect(f.service.choose(source, "move")).rejects.toThrow(backupPath!);
      expect(files(backupPath!)).toEqual(WHOLE);
      expect(f.repo.skills.choice(source)!.backupPath).toBe(backupPath);
      expect(fs.existsSync(source)).toBe(true);
    });
  });

  it("changes the folder that is called like the skill when two hold its name", async () => {
    const f = setup();
    const store = path.join(f.dataDir, "skills");
    const other = skill(path.join(store, "a-copy"), "mine", "other");
    skill(path.join(store, "mine"), "mine", "own");

    await f.service.save(ref("global", "mine"), null, md("mine", "edited"));
    expect(fs.readFileSync(path.join(store, "mine/SKILL.md"), "utf8")).toContain("edited");
    await f.service.remove(ref("global", "mine"), null);
    expect(fs.readdirSync(store)).toEqual(["a-copy"]);
    expect(fs.readFileSync(path.join(other, "SKILL.md"), "utf8")).toContain("other");

    skill(path.join(store, "b-copy"), "mine");
    await expect(f.service.remove(ref("global", "mine"), null)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(f.service.save(ref("global", "mine"), null, md("mine"))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.readdirSync(store)).toEqual(["a-copy", "b-copy"]);
  });

  it("reads, changes and removes the folder that is asked for when two hold a name", async () => {
    const f = setup();
    const own = skill(path.join(f.project, "mine"), "mine", "own");
    const other = skill(path.join(f.project, "a-copy"), "mine", "other");
    skill(path.join(f.root, "outside"), "mine");
    const target = ref("project", "mine");
    const text = (dir: string) => fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");

    expect((await f.service.readSkillMd(target, f.workspace.id, "a-copy")).skillMd).toContain("other");
    await f.service.save(target, f.workspace.id, md("mine", "edited"), { folder: "a-copy" });
    expect([text(own), text(other)]).toEqual([md("mine", "own"), md("mine", "edited")]);

    // Only a folder that the service lists itself, never a path.
    for (const folder of ["gone", "../../outside", other, ".."]) {
      await expect(f.service.remove(target, f.workspace.id, folder), folder).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(f.service.save(target, f.workspace.id, md("mine"), { folder }), folder).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(f.service.readSkillMd(target, f.workspace.id, folder), folder).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await f.service.remove(target, f.workspace.id, "a-copy");
    expect(fs.readdirSync(f.project)).toEqual(["mine"]);
    expect(fs.existsSync(path.join(f.root, "outside/SKILL.md"))).toBe(true);
  });

  it("does not overwrite a SKILL.md that changed since it was read", async () => {
    const f = setup();
    const dir = skill(path.join(f.dataDir, "skills/mine"));
    const file = path.join(dir, "SKILL.md");
    const target = ref("global", "mine");
    const save = (text: string, version: string) => f.service.save(target, null, text, { folder: "mine", version });
    const read = async () => (await f.service.readSkillMd(target, null, "mine")).version;

    const first = await read();
    fs.writeFileSync(file, md("mine", "changed elsewhere"));
    await expect(save(md("mine", "draft"), first)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("changed on disk") });
    expect(fs.readFileSync(file, "utf8")).toBe(md("mine", "changed elsewhere"));

    // Another file of the skill is not what is being saved.
    const second = await read();
    fs.writeFileSync(path.join(dir, "notes.md"), "n");
    await save(md("mine", "draft"), second);
    expect(fs.readFileSync(file, "utf8")).toBe(md("mine", "draft"));

    // A broken skill can be repaired here, and has a version too.
    fs.writeFileSync(file, "broken 1");
    const broken = await read();
    fs.writeFileSync(file, "broken 2");
    await expect(save(md("mine"), broken)).rejects.toMatchObject({ code: "CONFLICT" });
    await save(md("mine"), await read());

    // One that is gone is not made again.
    const last = await read();
    fs.rmSync(file);
    await expect(save(md("mine"), last)).rejects.toMatchObject({ code: "CONFLICT" });
    fs.rmSync(dir, { recursive: true });
    await expect(save(md("mine"), last)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("editing a project skill keeps its approval but never gives one", async () => {
    const f = setup();
    const dir = skill(path.join(f.project, "demo"));
    fs.writeFileSync(path.join(dir, "run.sh"), "unseen");
    const trusted = async () => (await f.service.list(f.workspace.id)).skills[0]!.trusted;

    await f.service.save(ref("project", "demo"), f.workspace.id, md("demo", "edit 1"));
    expect(await trusted()).toBe(false);
    await f.service.trustProject(f.workspace.id, (await f.service.list(f.workspace.id)).skills);
    await f.service.save(ref("project", "demo"), f.workspace.id, md("demo", "edit 2"));
    expect(await trusted()).toBe(true);
  });

  it("never removes a snapshot in place, since a run may be reading it", async () => {
    const f = setup();
    skill(path.join(f.dataDir, "skills/glob"));
    const [frozen] = await f.service.resolve([ref("global", "glob")], f.workspace);
    fs.writeFileSync(path.join(frozen!.dir, "SKILL.md"), md("glob", "altered"));
    const rm = vi.spyOn(fs.promises, "rm");
    await f.service.resolve([ref("global", "glob")], f.workspace);
    expect(rm.mock.calls.map(([target]) => target)).not.toContain(frozen!.dir);
    expect(fs.readFileSync(path.join(frozen!.dir, "SKILL.md"), "utf8")).toContain("Body of glob");
  });

  it("finds what a skill name means, whichever CLI asks", async () => {
    const f = setup();
    const kept = skill(path.join(f.home, ".claude/skills/kept"));
    await f.service.choose(kept, "keep");
    for (const root of [path.join(f.dataDir, "skills"), f.builtinDir]) skill(path.join(root, "both"));
    skill(path.join(f.project, "mine"));
    expect(await f.service.named(["both", "kept"], f.workspace)).toEqual([ref("global", "both"), ref("cli", "kept")]);
    // Not approved by the user yet.
    await expect(f.service.named(["mine"], f.workspace)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    f.service.setEnabled(ref("global", "both"), null, false);
    expect(await f.service.named(["both"], f.workspace)).toEqual([ref("builtin", "both")]);
  });
});
