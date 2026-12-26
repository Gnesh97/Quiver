import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderMembershipConfig, WsServerMessage } from "@acp/shared";
import type { WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import type { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { SkillInstaller } from "../skills/skill-install.js";
import { SkillService } from "../skills/skill-service.js";
import { createDaemonApp } from "./app.js";
import { scopeMcpToken } from "./auth-middleware.js";
import { registerSkillRoutes } from "./skill-routes.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

const SECRET = `ghp_${"a1".repeat(18)}`;
const md = (name: string, body = `Body of ${name}`, about = `About ${name}`) =>
  `---\nname: ${name}\ndescription: ${about}\n---\n${body}\n`;

function skill(dir: string, text = md(path.basename(dir))): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), text);
  return dir;
}

function setup() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-routes-")));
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
  const providerPool = {
    listStates: () => [{ membershipId: "c" }],
    getMembership: () => ({ id: "c", adapter: "claude-code" }) as ProviderMembershipConfig
  } as unknown as ProviderPool;
  const service = new SkillService({ repo, providerPool, dataDir, builtinDir, home });
  const published: WsServerMessage[] = [];
  const app = new Hono();
  const publish = (msg: WsServerMessage) => published.push(msg);
  registerSkillRoutes(app, service, new SkillInstaller({ repo, skills: service, onBroadcast: publish }), publish);
  const post = (route: string, body: unknown) =>
    app.request(`/api/skills/${route}`, { method: "POST", body: JSON.stringify(body) });
  const list = async () => (await app.request(`/api/skills?workspaceId=${workspace.id}`)).json() as Promise<any>;
  const read = (scope: string, name: string) => app.request(`/api/skills/${scope}/${name}?workspaceId=${workspace.id}`);
  const project = path.join(root, ".quiver", "skills");
  return { home, dataDir, builtinDir, root, project, repo, workspace, service, published, app, post, list, read };
}

const changed: WsServerMessage = { kind: "skills.changed" };

/** Windows lets an account link to a file only in Developer Mode or with the symlink right. A folder junction needs neither. */
function canLinkFiles(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-link-"));
  try {
    fs.writeFileSync(path.join(dir, "target"), "");
    fs.symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("skill routes", () => {
  it("lists switched-off skills as off and project skills with their real approval", async () => {
    const f = setup();
    skill(path.join(f.builtinDir, "shipped"));
    skill(path.join(f.project, "local"));
    const own = skill(path.join(f.home, ".claude/skills/mine"));
    skill(path.join(f.home, ".claude/skills/other"), md("other", "x", `Key ${SECRET}`));

    expect((await f.post("enabled", { scope: "builtin", name: "shipped", enabled: false })).status).toBe(200);
    expect((await f.post("cli-choice", { realPath: own, choice: "keep" })).status).toBe(200);
    const listed = await f.list();

    expect(listed.skills).toMatchObject([
      { name: "local", scope: "project", enabled: true, trusted: false },
      { name: "mine", scope: "cli", enabled: true },
      { name: "shipped", enabled: false, trusted: true }
    ]);
    expect(listed.skills).toHaveLength(3);
    expect(listed.cli).toMatchObject([{ name: "mine", choice: "keep" }, { name: "other", choice: "pending" }]);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
    expect(listed.warning).toBeNull();
    expect(f.published).toEqual([changed, changed]);
  });

  it("approves only the skills and contents that were shown", async () => {
    const f = setup();
    skill(path.join(f.project, "seen"));
    skill(path.join(f.project, "unseen"));
    skill(path.join(f.project, "edited"));
    const shown = (await f.list()).skills as { name: string; hash: string }[];
    skill(path.join(f.project, "edited"), md("edited", "Something else now"));

    const res = await f.post("trust", {
      workspaceId: f.workspace.id,
      skills: shown.filter((s) => s.name !== "unseen").map(({ name, hash }) => ({ name, hash }))
    });

    expect(res.status).toBe(200);
    expect((await f.list()).skills).toMatchObject([
      { name: "edited", trusted: false },
      { name: "seen", trusted: true },
      { name: "unseen", trusted: false }
    ]);
    expect((await f.post("trust", { workspaceId: f.workspace.id })).status).toBe(400);
    expect(f.published).toEqual([changed]);
  });

  it("saves, reads, imports, deletes and undoes, telling the app each time", async () => {
    const f = setup();
    const source = skill(path.join(f.home, "picked"), md("picked"));
    const own = skill(path.join(f.home, ".claude/skills/mine"));

    expect((await f.post("save", { scope: "global", name: "new-one", skillMd: md("new-one") })).status).toBe(200);
    expect(await (await f.read("global", "new-one")).json()).toEqual({
      skillMd: md("new-one"),
      // The version that was read, so that an approval can name it.
      hash: (await f.list()).skills.find((s: { name: string }) => s.name === "new-one").hash,
      version: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
    const stale = await f.post("save", { scope: "global", name: "new-one", skillMd: md("new-one", "x"), version: "0".repeat(64) });
    expect(stale.status).toBe(409);
    const imported = await f.post("import", { path: source, scope: "global" });
    expect(await imported.json()).toEqual({ skill: { scope: "global", name: "picked" } });
    expect((await f.post("delete", { scope: "global", name: "picked" })).status).toBe(200);
    expect((await f.post("cli-choice", { realPath: own, choice: "move" })).status).toBe(200);
    expect((await f.post("cli-undo", { realPath: own })).status).toBe(200);

    expect(f.published).toEqual([changed, changed, changed, changed, changed]);
    expect((await f.read("global", "picked")).status).toBe(404);
    expect((await f.read("team", "picked")).status).toBe(400);
  });

  it("acts on the folder of the row when two hold the same name", async () => {
    const f = setup();
    const store = path.join(f.dataDir, "skills");
    skill(path.join(store, "mine"), md("mine", "own"));
    skill(path.join(store, "a-copy"), md("mine", "other"));
    const target = { scope: "global", name: "mine", folder: "a-copy" };

    const read = await f.app.request("/api/skills/global/mine?folder=a-copy");
    expect(((await read.json()) as { skillMd: string }).skillMd).toBe(md("mine", "other"));
    expect((await f.post("save", { ...target, skillMd: md("mine", "edited") })).status).toBe(200);
    expect(fs.readFileSync(path.join(store, "a-copy/SKILL.md"), "utf8")).toBe(md("mine", "edited"));
    expect((await f.post("delete", target)).status).toBe(200);
    expect(fs.readdirSync(store)).toEqual(["mine"]);
  });

  it("refuses to edit a built-in skill", async () => {
    const f = setup();
    skill(path.join(f.builtinDir, "shipped"));

    const saved = await f.post("save", { scope: "builtin", name: "shipped", skillMd: md("shipped", "Mine now") });
    const deleted = await f.post("delete", { scope: "builtin", name: "shipped" });

    expect(saved.status).toBe(400);
    expect(deleted.status).toBe(400);
    expect(fs.readFileSync(path.join(f.builtinDir, "shipped", "SKILL.md"), "utf8")).toBe(md("shipped"));
    expect(f.published).toEqual([]);
  });

  it("hides secrets in what it shows and errors, and does not write the masks back", async () => {
    const f = setup();
    const text = md("keys", `Use ${SECRET} here`);
    const dir = skill(path.join(f.dataDir, "skills", "keys"), text);

    const { skillMd } = (await (await f.read("global", "keys")).json()) as { skillMd: string };
    expect(skillMd).not.toContain(SECRET);
    const saved = await f.post("save", { scope: "global", name: "keys", skillMd });
    expect(saved.status).toBe(400);
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toBe(text);

    const missing = await f.post("import", { path: path.join(f.home, SECRET), scope: "global" });
    expect(missing.status).toBe(400);
    expect(await missing.text()).not.toContain(SECRET);
  });

  it.skipIf(!canLinkFiles())("does not show what a linked SKILL.md points to", async () => {
    const f = setup();
    const outside = path.join(f.home, "private.txt");
    fs.writeFileSync(outside, "private words");
    const dir = path.join(f.project, "sly");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(outside, path.join(dir, "SKILL.md"));

    const res = await f.read("project", "sly");

    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("private words");
  });

  it("the MCP token cannot call a skill route", async () => {
    const f = setup();
    const mcpTokens = { worker: "w".repeat(64), lead: "l".repeat(64) };
    const { app } = createDaemonApp({
      repo: f.repo,
      orchestrator: { setBroadcaster() {} } as unknown as RunOrchestrator,
      worktreeManager: {} as WorktreeManager,
      token: "t".repeat(64),
      mcpTokens,
      dataDir: f.dataDir,
      skills: f.service
    });
    const query = `workspaceId=${f.workspace.id}`;
    const scoped = scopeMcpToken(mcpTokens.lead, new URLSearchParams(query));
    const routes: [string, string][] = [
      ["GET", ""], ["GET", "/builtin/shipped"], ["POST", "/enabled"], ["POST", "/save"], ["POST", "/delete"],
      ["POST", "/import"], ["POST", "/trust"], ["POST", "/cli-choice"], ["POST", "/cli-undo"],
      ["GET", "/installs"], ["POST", "/installs"], ["GET", "/installs/some-id/file"], ["POST", "/installs/some-id/approve"], ["POST", "/installs/some-id/dismiss"]
    ];
    for (const token of [mcpTokens.worker, mcpTokens.lead, scoped]) {
      for (const [method, route] of routes) {
        const res = await app.request(`http://127.0.0.1/api/skills${route}?${query}`, {
          method,
          headers: { host: "127.0.0.1", authorization: `Bearer ${token}` }
        });
        expect(res.status, `${method} ${route}`).toBe(401);
      }
    }
    const allowed = await app.request(`http://127.0.0.1/api/skills?${query}`, {
      headers: { host: "127.0.0.1", authorization: `Bearer ${"t".repeat(64)}` }
    });
    expect(allowed.status).toBe(200);
  });
});
