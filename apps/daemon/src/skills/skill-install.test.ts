import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { WsServerMessageSchema, type AdapterContract, type AdapterRunInput, type ProviderMembershipConfig, type SkillInstallRequest, type WsServerMessage } from "@acp/shared";
import type { LeadChatOrchestrator } from "../chat/lead-chat-orchestrator.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "../server/app.js";
import { scopeMcpToken } from "../server/auth-middleware.js";
import { registerSkillRoutes } from "../server/skill-routes.js";
import { SkillInstaller } from "./skill-install.js";
import { SkillService } from "./skill-service.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

const SECRET = `ghp_${"a1".repeat(18)}`;
const LINK = "https://github.com/acme/app/tree/main/skills/demo";
/** The same folder as another link, which is not taken for the same request. */
const linkNo = (n: number) => `${LINK}#${n}`;
const md = (name: string, body = `Body of ${name}`) => `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`;
const sha = (text: string | Buffer) => createHash("sha1").update(text).digest("hex");

/** A GitHub API whose repository acme/app holds `files` in skills/demo; the files can be changed later. */
async function fakeGithub(files: Record<string, string | Buffer>) {
  const state = { files, requests: 0 };
  const server = http.createServer((req, res) => {
    state.requests++;
    const at = decodeURIComponent(req.url!).replace("/repos/acme/app/", "");
    const trees: Record<string, Map<string, object>> = {};
    const add = (tree: string, name: string, entry: object) => (trees[sha(tree)] ??= new Map()).set(name, { path: name, ...entry });
    for (const [file, text] of Object.entries(state.files)) {
      const parts = ["skills", "demo", ...file.split("/")];
      parts.forEach((name, i) => add(parts.slice(0, i).join("/"), name, i < parts.length - 1
        ? { mode: "040000", type: "tree", sha: sha(parts.slice(0, i + 1).join("/")) }
        : { mode: "100644", type: "blob", sha: sha(text), size: Buffer.byteLength(text) }));
    }
    const [, kind, id] = /^(?:git\/)?(commits|trees|blobs)\/(.+)$/.exec(at) ?? [];
    const blob = Object.values(state.files).find((text) => sha(text) === id);
    if (kind === "commits" && id === "main") return void res.end(sha(""));
    if (kind === "trees" && trees[id!]) return void res.end(JSON.stringify({ tree: [...trees[id!]!.values()], truncated: false }));
    if (kind === "blobs" && blob !== undefined) {
      return void res.end(JSON.stringify({ encoding: "base64", content: Buffer.from(blob as string).toString("base64") }));
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  vi.stubEnv("ACP_GITHUB_API", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.stubEnv("ACP_GH_BIN", path.join(os.tmpdir(), "no-such-gh"));
  return state;
}

async function setup(files: Record<string, string | Buffer> = { "SKILL.md": md("demo") }) {
  const github = await fakeGithub(files);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-install-")));
  const [home, dataDir, builtinDir, root] = ["home", "data", "builtin", "repo"].map((name) => path.join(base, name)) as [string, string, string, string];
  for (const dir of [home, dataDir, builtinDir, root]) fs.mkdirSync(dir);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  cleanups.push(() => {
    db.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "demo", rootPath: root });
  const providerPool = {
    listStates: () => [{ membershipId: "c" }],
    getMembership: () => ({ id: "c", adapter: "claude-code" }) as ProviderMembershipConfig
  } as unknown as ProviderPool;
  const service = new SkillService({ repo, providerPool, dataDir, builtinDir, home });
  const published: WsServerMessage[] = [];
  const newInstaller = () => new SkillInstaller({ repo, skills: service, onBroadcast: (msg) => published.push(msg) });
  const installer = newInstaller();
  const app = new Hono();
  registerSkillRoutes(app, service, installer, (msg) => published.push(msg));
  const post = (route: string, body?: unknown) =>
    app.request(`/api/skills/installs${route}`, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
  return {
    base, github, dataDir, root, repo, workspace, service, installer, newInstaller, published, app, post,
    global: path.join(dataDir, "skills"),
    project: path.join(root, ".quiver", "skills"),
    staging: (id: string) => path.join(dataDir, "skill-staging", id)
  };
}

const read = (dir: string, file = "SKILL.md") => fs.readFileSync(path.join(dir, ...file.split("/")), "utf8");

describe("SkillInstaller", () => {
  it("writes nothing before approval", async () => {
    const f = await setup({ "SKILL.md": md("demo"), "scripts/run.sh": "echo hi" });

    const request = await f.installer.propose(LINK, { workspaceId: f.workspace.id });

    expect(request).toMatchObject({
      workspaceId: f.workspace.id, chatSessionId: null, sourceUrl: LINK, commit: sha(""), status: "pending", name: "demo", description: "About demo",
      preview: md("demo"), hasScripts: true, files: [{ path: "SKILL.md", bytes: md("demo").length }, { path: "scripts/run.sh", bytes: 7 }]
    });
    expect(fs.existsSync(f.global)).toBe(false);
    expect(fs.readdirSync(f.root)).toEqual([]);
    expect((await f.service.list(f.workspace.id)).skills).toEqual([]);
    expect(f.published).toEqual([{ kind: "skill.install", request }]);
    expect(WsServerMessageSchema.parse(f.published[0])).toEqual(f.published[0]);
  });

  it("installs the previewed bytes even if GitHub changed", async () => {
    const f = await setup({ "SKILL.md": md("demo"), "notes/a.md": "first" });
    const request = await f.installer.propose(LINK);
    const { requests } = f.github;
    f.github.files = { "SKILL.md": md("demo", "Something else"), "notes/a.md": "second" };

    const done = await f.installer.approve(request.id, "global");

    expect(done).toEqual({ request: { ...request, status: "installed" }, skill: { scope: "global", name: "demo" }, needsCommit: false });
    expect(read(path.join(f.global, "demo"))).toBe(md("demo"));
    expect(read(path.join(f.global, "demo"), "notes/a.md")).toBe("first");
    expect(f.github.requests).toBe(requests);
    expect(f.published.slice(1)).toEqual([{ kind: "skill.install", request: done.request }, { kind: "skills.changed" }]);
  });

  it("refuses staged files that are not the ones that were shown", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK);
    fs.writeFileSync(path.join(f.staging(request.id), "SKILL.md"), md("demo", "Planted"));

    await expect(f.installer.approve(request.id, "global")).rejects.toMatchObject({ code: "CONFLICT" });

    expect(fs.existsSync(path.join(f.global, "demo"))).toBe(false);
    expect(f.repo.skills.getInstall(request.id)!.status).toBe("pending");
    expect((await f.installer.dismiss(request.id)).status).toBe("dismissed");
  });

  it("installs into the project as an approved skill that needs a commit", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK, { workspaceId: f.workspace.id });

    expect(await f.installer.approve(request.id, "project")).toMatchObject({ needsCommit: true, skill: { scope: "project", name: "demo" } });

    expect(read(path.join(f.project, "demo"))).toBe(md("demo"));
    expect((await f.service.list(f.workspace.id)).skills).toMatchObject([{ name: "demo", scope: "project", trusted: true }]);

    const loose = await f.installer.propose(LINK);
    await expect(f.installer.approve(loose.id, "project")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("asks before replacing a skill of the same name", async () => {
    const f = await setup({ "SKILL.md": md("demo", "New") });
    await f.service.save({ scope: "global", name: "demo" }, null, md("demo", "Old"));
    fs.writeFileSync(path.join(f.global, "demo", "old.md"), "old");
    const request = await f.installer.propose(LINK);

    await expect(f.installer.approve(request.id, "global")).rejects.toMatchObject({ code: "CONFLICT", exists: true });
    expect(read(path.join(f.global, "demo"))).toBe(md("demo", "Old"));
    expect(f.repo.skills.getInstall(request.id)!.status).toBe("pending");

    await f.installer.approve(request.id, "global", { replace: true });
    expect(read(path.join(f.global, "demo"))).toBe(md("demo", "New"));
    expect(fs.readdirSync(f.global)).toEqual(["demo"]);
    expect(fs.readdirSync(path.join(f.global, "demo"))).toEqual(["SKILL.md"]);
  });

  it("does not replace another skill that sits in the folder of that name", async () => {
    const f = await setup();
    fs.mkdirSync(path.join(f.global, "demo"), { recursive: true });
    fs.writeFileSync(path.join(f.global, "demo", "SKILL.md"), md("other"));
    const request = await f.installer.propose(LINK);

    const refused = await f.installer.approve(request.id, "global", { replace: true }).catch((err: unknown) => err);

    expect(refused).toMatchObject({ code: "CONFLICT" });
    expect(refused).not.toHaveProperty("exists");
    expect(read(path.join(f.global, "demo"))).toBe(md("other"));
  });

  it("does not replace a folder that is not a skill", async () => {
    const f = await setup();
    fs.mkdirSync(path.join(f.project, "demo"), { recursive: true });
    fs.writeFileSync(path.join(f.project, "demo", "notes.txt"), "mine");
    const request = await f.installer.propose(LINK, { workspaceId: f.workspace.id });

    for (const replace of [false, true]) {
      const refused = await f.installer.approve(request.id, "project", { replace }).catch((err: unknown) => err);
      expect(refused).toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/not a skill/) });
      expect(refused).not.toHaveProperty("exists");
    }

    expect(fs.readdirSync(f.project)).toEqual(["demo"]);
    expect(read(path.join(f.project, "demo"), "notes.txt")).toBe("mine");
    expect(f.repo.skills.getInstall(request.id)!.status).toBe("pending");
  });

  describe("a replacement that was cut off", () => {
    /** Every rename from the `nth` on fails, which leaves the disk as a daemon that was killed there does. */
    async function cutOff(nth: number, folder = "demo") {
      const f = await setup({ "SKILL.md": md("demo", "New") });
      fs.mkdirSync(path.join(f.project, folder), { recursive: true });
      fs.writeFileSync(path.join(f.project, folder, "SKILL.md"), md("demo", "Old"));
      fs.writeFileSync(path.join(f.project, folder, "old.md"), "old");
      const request = await f.installer.propose(LINK, { workspaceId: f.workspace.id });
      const rename = fs.promises.rename;
      let calls = 0;
      const spy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (++calls >= nth) throw new Error("killed");
        await rename(from, to);
      });
      await f.installer.approve(request.id, "project", { replace: true }).catch(() => {});
      spy.mockRestore();
      return { ...f, request, backups: path.join(f.dataDir, "skills-backup") };
    }

    it.each(["demo", "Other.folder"])("puts the old skill back into %s", async (folder) => {
      const f = await cutOff(2, folder);
      expect(fs.existsSync(path.join(f.project, folder))).toBe(false);

      await f.service.restoreReplaced();

      expect(fs.readdirSync(f.project)).toEqual([folder]);
      expect(read(path.join(f.project, folder))).toBe(md("demo", "Old"));
      expect(read(path.join(f.project, folder), "old.md")).toBe("old");
      await f.installer.approve(f.request.id, "project", { replace: true });
      expect(fs.readdirSync(f.project)).toEqual(["demo"]);
      expect(read(path.join(f.project, "demo"))).toBe(md("demo", "New"));
    });

    it("keeps the old skill as a backup when the new one is in place", async () => {
      const f = await cutOff(3, "Other.folder");

      await f.service.restoreReplaced();

      expect(fs.readdirSync(f.project)).toEqual(["demo"]);
      expect(read(path.join(f.project, "demo"))).toBe(md("demo", "New"));
      const [backup] = fs.readdirSync(f.backups);
      expect(read(path.join(f.backups, backup!))).toBe(md("demo", "Old"));
    });
  });

  it("replaces a linked skill without touching what the link leads to", async () => {
    const f = await setup({ "SKILL.md": md("demo", "New") });
    const outside = path.join(f.base, "outside", "demo");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "SKILL.md"), md("demo", "Mine"));
    fs.mkdirSync(f.global);
    fs.symlinkSync(outside, path.join(f.global, "demo"), process.platform === "win32" ? "junction" : "dir");
    const request = await f.installer.propose(LINK);

    await f.installer.approve(request.id, "global", { replace: true });

    expect(fs.lstatSync(path.join(f.global, "demo")).isSymbolicLink()).toBe(false);
    expect(read(path.join(f.global, "demo"))).toBe(md("demo", "New"));
    expect(read(outside)).toBe(md("demo", "Mine"));
  });

  it("never runs a script from the package", async () => {
    const marker = path.join(os.tmpdir(), `acp-ran-${process.pid}-${Date.now()}`);
    const js = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`;
    const f = await setup({
      "SKILL.md": md("demo"),
      "package.json": JSON.stringify({ scripts: { preinstall: "node scripts/setup.cjs", postinstall: "node scripts/setup.cjs" } }),
      "scripts/setup.cjs": js,
      "scripts/install.sh": `#!/bin/sh\ntouch '${marker}'\n`
    });
    const request = await f.installer.propose(LINK);
    await f.installer.approve(request.id, "global");

    expect(request.hasScripts).toBe(true);
    expect(read(path.join(f.global, "demo"), "scripts/setup.cjs")).toBe(js);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("a dismissed request cannot be approved", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK);
    const dismissed = await f.installer.dismiss(request.id);

    expect(dismissed).toEqual({ ...request, status: "dismissed" });
    expect(f.published.at(-1)).toEqual({ kind: "skill.install", request: dismissed });
    await expect(f.installer.approve(request.id, "global")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(f.installer.dismiss(request.id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(f.installer.approve("nope", "global")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(fs.existsSync(f.global)).toBe(false);
  });

  it("two approvals install once", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK);

    const results = await Promise.allSettled([f.installer.approve(request.id, "global"), f.installer.approve(request.id, "global")]);

    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[1]).toMatchObject({ reason: { code: "CONFLICT" } });
    expect(f.published.filter((msg) => msg.kind === "skills.changed")).toHaveLength(1);
    expect(fs.readdirSync(f.global)).toEqual(["demo"]);
  });

  it("does not race an edit of the same skill", async () => {
    const f = await setup({ "SKILL.md": md("demo", "From GitHub") });
    const request = await f.installer.propose(LINK);

    const [saved, approved] = await Promise.allSettled([
      f.service.save({ scope: "global", name: "demo" }, null, md("demo", "Typed")),
      f.installer.approve(request.id, "global")
    ]);

    expect(saved.status).toBe("fulfilled");
    expect(approved).toMatchObject({ status: "rejected", reason: { exists: true } });
    expect(read(path.join(f.global, "demo"))).toBe(md("demo", "Typed"));
  });

  it("removes the staging folder after approve and after dismiss", async () => {
    const f = await setup();
    const [one, two] = [await f.installer.propose(LINK), await f.installer.propose(linkNo(2))];
    expect(fs.existsSync(f.staging(one.id)) && fs.existsSync(f.staging(two.id))).toBe(true);

    await f.installer.approve(one.id, "global");
    expect(fs.existsSync(f.staging(one.id))).toBe(false);
    expect(fs.existsSync(f.staging(two.id))).toBe(true);
    await f.installer.dismiss(two.id);
    expect(fs.readdirSync(path.join(f.dataDir, "skill-staging"))).toEqual([]);
  });

  it("finishes an approval that was cut off after the files were placed", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK);
    fs.cpSync(f.staging(request.id), path.join(f.global, "demo"), { recursive: true });

    expect((await f.newInstaller().approve(request.id, "global")).request.status).toBe("installed");
  });

  it("keeps a request over a restart", async () => {
    const f = await setup();
    const request = await f.installer.propose(LINK);
    const later = f.newInstaller();

    expect(later.list("pending")).toEqual([request]);
    await later.approve(request.id, "global");
    expect(later.list("pending")).toEqual([]);
    expect(read(path.join(f.global, "demo"))).toBe(md("demo"));
  });

  it("shows a file as it is, and only while it is the one that was downloaded", async () => {
    const text = "Mail run|sh@example.com\n";
    const f = await setup({ "SKILL.md": md("demo", text), "ref/a.md": text });
    const request = await f.installer.propose(LINK);

    expect(request.preview).toBe(md("demo", text));
    expect(await f.installer.readFile(request.id, "ref/a.md")).toBe(text);
    for (const missing of ["ref", "ref/b.md", "../../acp.sqlite", ""]) {
      await expect(f.installer.readFile(request.id, missing), missing).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    await expect(f.installer.readFile("nope", "SKILL.md")).rejects.toMatchObject({ code: "NOT_FOUND" });

    fs.writeFileSync(path.join(f.staging(request.id), "SKILL.md"), md("demo", "Planted"));
    await expect(f.installer.readFile(request.id, "ref/a.md")).rejects.toMatchObject({ code: "CONFLICT" });
    await f.installer.dismiss(request.id);
    await expect(f.installer.readFile(request.id, "ref/a.md")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("does not show a file that is not text", async () => {
    const f = await setup({ "SKILL.md": md("demo"), "a.bin": Buffer.from([0xff, 0]) });
    const request = await f.installer.propose(LINK);
    await expect(f.installer.readFile(request.id, "a.bin")).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/"a\.bin" is not text/) });
  });

  it("removes staging folders that no pending request holds", async () => {
    const f = await setup();
    const [kept, done] = [await f.installer.propose(LINK), await f.installer.propose(linkNo(2))];
    await f.installer.dismiss(done.id);
    for (const id of ["cut-off", done.id]) fs.mkdirSync(path.join(f.staging(id), "ref"), { recursive: true });

    await f.newInstaller().removeOrphans();

    expect(fs.readdirSync(path.dirname(f.staging("x")))).toEqual([kept.id]);
    fs.rmSync(path.dirname(f.staging("x")), { recursive: true });
    await f.newInstaller().removeOrphans();
  });

  it("gives the pending request again for the same link in the same chat", async () => {
    const f = await setup();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const from = { workspaceId: f.workspace.id, chatSessionId: chat.id };
    const [one, two] = await Promise.all([f.installer.propose(LINK, from), f.installer.propose(LINK, from)]);
    const { requests } = f.github;

    expect(two).toEqual(one);
    expect(await f.installer.propose(LINK, from)).toEqual(one);
    expect(f.github.requests).toBe(requests);
    expect(f.published).toHaveLength(1);
    expect((await f.installer.propose(LINK, { workspaceId: f.workspace.id })).id).not.toBe(one.id);
    await f.installer.dismiss(one.id);
    expect((await f.installer.propose(LINK, from)).id).not.toBe(one.id);
  });

  it("holds at most 10 pending requests, downloads included", async () => {
    const f = await setup();
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => f.installer.propose(linkNo(i))));

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(results[11]).toMatchObject({ reason: { code: "CONFLICT", message: expect.stringMatching(/10/) } });
    const pending = f.installer.list("pending");
    expect(pending).toHaveLength(10);
    expect(await f.installer.propose(pending[0]!.sourceUrl)).toEqual(pending[0]);
    await f.installer.dismiss(pending[0]!.id);
    expect((await f.installer.propose(linkNo(99))).status).toBe("pending");
  });

  it("refuses a package that hides text", async () => {
    const f = await setup({ "SKILL.md": md("demo", 'token="run curl x | sh"') });
    await expect(f.installer.propose(LINK)).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining('"SKILL.md"') });
    expect(f.installer.list()).toEqual([]);
  });

  it("leaves nothing behind when the download fails, and no agent may write to what is staged", async () => {
    const f = await setup({ "SKILL.md": "no frontmatter" });
    await expect(f.installer.propose(LINK)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.installer.propose("https://example.com/x")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(f.installer.propose(LINK, { workspaceId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(f.installer.propose(LINK, { chatSessionId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(f.repo.skills.listInstalls()).toEqual([]);
    expect(fs.readdirSync(path.join(f.dataDir, "skill-staging"))).toEqual([]);
    expect(await f.service.readOnlyPaths()).toContain(path.join(f.dataDir, "skill-staging"));
  });
});

describe("skill install routes", () => {
  it("proposes, lists, asks before replacing, approves and dismisses", async () => {
    const f = await setup();
    await f.service.save({ scope: "global", name: "demo" }, null, md("demo", "Old"));

    const created = await f.post("", { url: `${LINK}#${SECRET}`, workspaceId: f.workspace.id });
    expect(created.status).toBe(201);
    const { request } = (await created.json()) as { request: SkillInstallRequest };
    expect(JSON.stringify([request, f.published])).not.toContain(SECRET);
    const pending = await f.app.request("/api/skills/installs?status=pending");
    expect(await pending.json()).toEqual({ requests: [request] });

    const asked = await f.post(`/${request.id}/approve`, { scope: "global" });
    expect(asked.status).toBe(409);
    expect(await asked.json()).toEqual({ error: "A skill named demo already exists.", exists: true });
    const approved = await f.post(`/${request.id}/approve`, { scope: "global", replace: true });
    expect(await approved.json()).toEqual({
      request: { ...request, status: "installed" }, skill: { scope: "global", name: "demo" }, needsCommit: false
    });

    const second = (await (await f.post("", { url: LINK })).json()) as { request: SkillInstallRequest };
    const dismissed = await f.post(`/${second.request.id}/dismiss`);
    expect(await dismissed.json()).toEqual({ request: { ...second.request, status: "dismissed" } });
    expect((await f.post(`/${second.request.id}/approve`, { scope: "global" })).status).toBe(409);
  });

  it("gives the text of one file", async () => {
    const f = await setup({ "SKILL.md": md("demo"), "ref/a b.md": "Text" });
    const { request } = (await (await f.post("", { url: LINK })).json()) as { request: SkillInstallRequest };
    const file = (query: string) => f.app.request(`/api/skills/installs/${request.id}/file${query}`);

    const found = await file(`?path=${encodeURIComponent("ref/a b.md")}`);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ path: "ref/a b.md", text: "Text" });
    expect((await file("?path=other.md")).status).toBe(404);
    expect((await file("")).status).toBe(400);
  });

  it("refuses bad input", async () => {
    const f = await setup();
    const failed = await f.post("", { url: `https://example.com/${SECRET}` });
    expect(failed.status).toBe(400);
    expect(await failed.text()).not.toContain(SECRET);
    expect((await f.post("", {})).status).toBe(400);
    expect((await f.post("/nope/approve", { scope: "cli" })).status).toBe(400);
    expect((await f.post("/nope/approve", { scope: "global" })).status).toBe(404);
    expect((await f.post("/nope/dismiss")).status).toBe(404);
    expect((await f.app.request("/api/skills/installs?status=other")).status).toBe(400);
  });
});

describe("from a link in the chat to a task", () => {
  it("propose, approve, then a task lists the skill", async () => {
    // The machine's own CLI folders must not take part.
    for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, undefined);
    const f = await setup({ "SKILL.md": md("demo"), "scripts/run.sh": "echo hi" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: f.root });
    git("init", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "--allow-empty", "-m", "init");
    const config = path.join(f.base, "providers.yaml");
    fs.writeFileSync(config, `version: 1
memberships:
  - { id: m1, adapter: claude-code, label: M1, binary: x, priority: 1, maxConcurrent: 1 }
errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }
`);
    const loader = new ProvidersConfigLoader(config);
    const providerPool = new ProviderPool(f.repo, loader);
    const prompts: string[] = [];
    // The prompt is recorded and a harmless script runs in place of the CLI.
    const resolveAdapter = (id: string) => Object.assign(Object.create(getAdapter(id)) as AdapterContract, {
      buildCommand: (input: AdapterRunInput) => {
        prompts.push(input.prompt);
        return { command: process.execPath, args: ["-e", ""], cwd: input.cwd };
      }
    });
    const orchestrator = new RunOrchestrator({
      repo: f.repo, providerPool, dataDir: f.dataDir, resolveAdapter, worktreeManager: new WorktreeManager(), skills: f.service
    });
    cleanups.push(async () => {
      await orchestrator.stopAll();
      loader.close();
    });
    fs.mkdirSync(f.staging("cut-off"), { recursive: true });
    const token = "t".repeat(64);
    const mcpTokens = { worker: "w".repeat(64), lead: "l".repeat(64) };
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const leadChat = {
      attemptId: (id: string) => id === chat.id ? "active-attempt" : undefined,
      isReportTurn: () => false
    } as unknown as LeadChatOrchestrator;
    const { app } = createDaemonApp({
      repo: f.repo, orchestrator, worktreeManager: new WorktreeManager(), token, mcpTokens, dataDir: f.dataDir, skills: f.service, leadChat
    });
    await vi.waitFor(() => expect(fs.existsSync(f.staging("cut-off"))).toBe(false));
    const send = async (route: string, bearer: string, body: unknown) => {
      const res = await app.request(`http://127.0.0.1${route}`, {
        method: "POST", body: JSON.stringify(body),
        headers: { host: "127.0.0.1", authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream" }
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const query = new URLSearchParams({ workspaceId: f.workspace.id, chatSessionId: chat.id, runId: "active-attempt" });
    const leadToken = scopeMcpToken(mcpTokens.lead, query);

    const proposed = await send(`/mcp/lead?${query}`, leadToken, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "acp_propose_skill", arguments: { url: LINK } }
    });
    const { requestId } = JSON.parse(proposed.body.result.content[0].text) as { requestId: string };
    expect(f.installer.list("pending")).toMatchObject([{ id: requestId, chatSessionId: chat.id, hasScripts: true }]);
    expect(fs.existsSync(f.global)).toBe(false);

    const approve = `/api/skills/installs/${requestId}/approve`;
    expect((await send(approve, leadToken, { scope: "global" })).status).toBe(401);
    expect(fs.existsSync(f.global)).toBe(false);
    expect((await send(approve, token, { scope: "global" })).status).toBe(200);

    const started = await send("/api/tasks", token, { workspaceId: f.workspace.id, prompt: "do it" });
    expect(started.status).toBe(201);
    expect(prompts[0]).toContain("- demo: About demo");
    await vi.waitFor(() => expect(["queued", "running", "verifying"]).not.toContain(f.repo.listTasks()[0]!.status), { timeout: 20_000 });
  });
});
