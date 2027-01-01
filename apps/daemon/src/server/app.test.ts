import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocket } from "ws";
import { VaultConfigSchema, VaultSyncRecordSchema, type AdapterContract, type InboxItem, type ModelSelection } from "@acp/shared";
import { ProvidersConfigLoader, RoutingConfigLoader, WorktreeManager } from "@acp/core";
import { LeadChatOrchestrator } from "../chat/lead-chat-orchestrator.js";
import { CheckProposalService } from "../mcp/check-proposals.js";
import type { MergeQueue } from "../orchestrator/merge-queue.js";
import { SpecEngine } from "../spec/spec-engine.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { createSecurityMiddleware, scopeMcpToken } from "./auth-middleware.js";
import { buildMcpBridge, RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { PtyTerminalManager } from "../terminal/pty-manager.js";
import type { VaultSyncService } from "../vault/vault-sync-service.js";
import { broadcastWithBackpressure, createDaemonApp, MAX_WS_BUFFERED_BYTES } from "./app.js";

const tmpDirs: string[] = [];
const pinnedWorker = {
  mode: "pinned",
  primary: { accountId: "claude-b", model: "claude-haiku-5-5", reasoningEffort: "high" },
  fallback: null
} satisfies ModelSelection;

function createMockRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-api-"));
  tmpDirs.push(dir);
  execFileSync("git", ["init", "-b", "trunk"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n", "utf8");
  execFileSync("git", ["add", "a.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("Daemon HTTP security & task lifecycle", () => {
  it("accepts a query token on /ws and requires Bearer authentication elsewhere", async () => {
    const token = "c".repeat(64);
    const app = new Hono();
    app.use("*", createSecurityMiddleware(token));
    app.get("/ws", (c) => c.body(null, 204));
    app.get("/health", (c) => c.body(null, 204));
    const headers = { Host: "127.0.0.1:4000", Origin: "app://-" };

    const ws = await app.request(`http://127.0.0.1:4000/ws?token=${token}`, { headers });
    expect(ws.status).toBe(204);
    expect(ws.headers.get("access-control-allow-origin")).toBe("app://-");
    const wsFile = await app.request(`http://127.0.0.1:4000/ws?token=${token}`, {
      headers: { Host: "127.0.0.1:4000", Origin: "file://" }
    });
    expect(wsFile.status).toBe(204);
    expect(wsFile.headers.get("access-control-allow-origin")).toBe("file://");
    const wsEvil = await app.request(`http://127.0.0.1:4000/ws?token=${token}`, {
      headers: { Host: "127.0.0.1:4000", Origin: "https://evil.example.com" }
    });
    expect(wsEvil.status).toBe(403);
    expect((await app.request(`http://127.0.0.1:4000/health?token=${token}`, { headers })).status).toBe(401);
    expect((await app.request("http://127.0.0.1:4000/health", {
      headers: { ...headers, Authorization: `Bearer ${token}` }
    })).status).toBe(204);
  });

  it("enforces access and executes a task after an attached folder is deleted", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-data-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const worktrees = new WorktreeManager();
    const token = "c".repeat(64);

    const buildCommand = vi.fn<AdapterContract["buildCommand"]>(({ cwd, prompt, addDirs }) => ({
      command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync('a.txt', 'changed\\n'); console.log('ok-line');`,
        "--", ...(addDirs ?? []).flatMap(dir => ["--add-dir", dir]), prompt],
      cwd
    }));
    const fakeAdapter: AdapterContract = {
      id: "codex-cli",
      binary: process.execPath,
      capabilities: {
        supportsJsonStream: true,
        supportsMidFlightSteering: false,
        supportsSessionResume: false,
        supportsMcpInjection: false,
        supportsEffortFlag: false,
        supportsApprovalHook: false
      },
      buildCommand,
      parseLine: (line, stream) => ({ type: "run.output", summary: line, data: { stream }, highSignal: false }),
      buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", ""], cwd }),
      healthCheck: async () => ({ ok: true, version: "test", error: null }),
      classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text })
    };

    const orchestrator = new RunOrchestrator({
      repo,
      worktreeManager: worktrees,
      dataDir,
      resolveAdapter: () => fakeAdapter
    });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager: worktrees, token, dataDir });

    // CORS preflight with allowed local Origin -> 204 without Bearer token
    const preflightOk = await app.request("http://127.0.0.1:4000/api/tasks", {
      method: "OPTIONS",
      headers: {
        Host: "127.0.0.1:4000",
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Authorization, Content-Type"
      }
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(preflightOk.headers.get("vary")).toBe("Origin");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("OPTIONS");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(preflightOk.headers.get("access-control-allow-headers")).toContain("Authorization");

    // CORS preflight with disallowed Origin -> 403
    const preflightEvil = await app.request("http://127.0.0.1:4000/api/tasks", {
      method: "OPTIONS",
      headers: { Host: "127.0.0.1:4000", Origin: "https://evil.example.com" }
    });
    expect(preflightEvil.status).toBe(403);

    // Unauthenticated -> 401
    const unauth = await app.request("http://127.0.0.1:4000/health", {
      headers: { Host: "127.0.0.1:4000" }
    });
    expect(unauth.status).toBe(401);

    // Evil Host -> 403
    const evilHost = await app.request("http://127.0.0.1:4000/health", {
      headers: { Host: "evil.example.com", Authorization: `Bearer ${token}` }
    });
    expect(evilHost.status).toBe(403);

    // Evil Origin -> 403
    const evilOrigin = await app.request("http://127.0.0.1:4000/health", {
      headers: { Host: "127.0.0.1:4000", Origin: "https://evil.example.com", Authorization: `Bearer ${token}` }
    });
    expect(evilOrigin.status).toBe(403);

    const invalidToken = await app.request("http://127.0.0.1:4000/health", {
      headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${"d".repeat(64)}` }
    });
    expect(invalidToken.status).toBe(401);

    const queryToken = await app.request(`http://127.0.0.1:4000/health?token=${token}`, {
      headers: { Host: "127.0.0.1:4000" }
    });
    expect(queryToken.status).toBe(401);

    const wsUnauthorized = await app.request("http://127.0.0.1:4000/ws?token=invalid", {
      headers: { Host: "127.0.0.1:4000", Upgrade: "websocket" }
    });
    expect(wsUnauthorized.status).toBe(401);

    // Authenticated workspace + task creation
    const authHeaders = {
      Host: "127.0.0.1:4000",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    };

    const malformed = await app.request("http://127.0.0.1:4000/api/workspaces", {
      method: "POST",
      headers: authHeaders,
      body: "{"
    });
    expect(malformed.status).toBe(400);

    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-nongit-api-"));
    tmpDirs.push(nonGitDir);
    const badRepo = await app.request("http://127.0.0.1:4000/api/workspaces", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "bad", rootPath: nonGitDir })
    });
    expect(badRepo.status).toBe(400);

    const wsRes = await app.request("http://127.0.0.1:4000/api/workspaces", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "demo", rootPath: repoDir })
    });
    expect(wsRes.status).toBe(201);
    const ws = (await wsRes.json()) as { id: string; mainBranch: string };
    expect(ws.mainBranch).toBe("trunk");

    const upload = (name: string, id = ws.id, body = Uint8Array.of(1, 2), type = "application/octet-stream") => app.request(
      `http://127.0.0.1:4000/api/workspaces/${id}/attachments?name=${name}`, {
        method: "POST", headers: { ...authHeaders, "Content-Type": type }, body
      });
    expect((await upload("notes.txt", ws.id, new Uint8Array(10 * 1024 * 1024 + 1))).status).toBe(413);
    expect((await upload("notes.txt", ws.id, Uint8Array.of(1), "text/plain")).status).toBe(415);
    expect((await upload("bad.exe")).status).toBe(400);
    expect((await upload("notes.txt", "missing")).status).toBe(404);
    const uploaded = await upload("notes.txt");
    expect(uploaded.status).toBe(201);
    const { ref, name } = await uploaded.json() as { ref: string; name: string };
    expect(name).toBe("notes.txt");
    const file = path.join(dataDir, "attachments", ws.id, ref.slice("@attachment:".length));
    expect(fs.readFileSync(file)).toEqual(Buffer.from([1, 2]));

    const removed = fs.mkdtempSync(path.join(os.tmpdir(), "acp-removed-attachment-"));
    tmpDirs.push(removed);
    const attached = await app.request(`http://127.0.0.1:4000/api/workspaces/${ws.id}/attached-folders`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ folders: [{ path: removed, label: "Removed docs", access: "read-write" }] })
    });
    expect(attached.status).toBe(200);
    fs.rmdirSync(removed);

    const taskRes = await app.request("http://127.0.0.1:4000/api/tasks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ workspaceId: ws.id, prompt: `change a.txt using ${ref}` })
    });
    expect(taskRes.status).toBe(201);
    const created = (await taskRes.json()) as { task: { id: string }; run: { id: string } };
    const args = buildCommand.mock.results[0]!.value.args;
    expect(args.slice(-3, -1)).toEqual(["--add-dir", path.dirname(file)]);
    expect(args.at(-1)).toContain(file);
    expect(repo.getTask(created.task.id)!.prompt).toBe(`change a.txt using ${ref}`);
    expect(buildCommand.mock.calls[0]?.[0].writableDirs).toBeUndefined();
    expect(repo.listEventsByTask(created.task.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "task.warning", payload: expect.objectContaining({ summary: expect.stringContaining("Removed docs") }) })
    ]));

    // Wait for mock adapter completion
    const deadline = Date.now() + 40_000;
    let status = "running";
    while (status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      const detail = await app.request(`http://127.0.0.1:4000/api/tasks/${created.task.id}`, { headers: authHeaders });
      const body = (await detail.json()) as { task: { status: string }; diff: string };
      status = body.task.status;
      if (status !== "running") {
        expect(body.diff).toContain("+changed");
      }
    }
    expect(status).toBe("done");

    const logsRes = await app.request(`http://127.0.0.1:4000/api/runs/${created.run.id}/logs`, {
      headers: authHeaders
    });
    const logs = (await logsRes.json()) as { entries: Array<{ line: string; offset: number }>; nextOffset: number };
    expect(logs.entries.some((e) => e.line.includes("ok-line"))).toBe(true);
    expect(logs.entries[0]?.offset).toBe(0);
    expect(logs.nextOffset).toBe(fs.statSync(repo.getTaskRun(created.run.id)!.logPath).size);
    db.close();
  });
});

function createFixture() {
  const repoDir = createMockRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-data-"));
  tmpDirs.push(dataDir);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const worktreeManager = new WorktreeManager();
  const workspace = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "trunk" });
  const token = "c".repeat(64);
  const headers = {
    Host: "127.0.0.1:4000",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
  return { dataDir, db, repo, worktreeManager, workspace, token, headers };
}

it("lists local branches and changes the workspace base independently of existing worktrees", async () => {
  const db = openDatabase(":memory:");
  try {
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const workspace = repo.createWorkspace({ name: "demo", rootPath: process.cwd(), mainBranch: "dev" });
    const worktreeManager = new WorktreeManager();
    vi.spyOn(worktreeManager, "listLocalBranches").mockResolvedValue(["dev", "main"]);
    const deps = { repo, worktreeManager, dataDir: process.cwd(), token: "c".repeat(64) };
    const { app } = createDaemonApp({ ...deps, orchestrator: new RunOrchestrator(deps) });
    const headers = { Host: "127.0.0.1:4000", Authorization: `Bearer ${deps.token}` };
    const url = `http://127.0.0.1:4000/api/workspaces/${workspace.id}`;
    const change = (mainBranch: unknown, base = url) => app.request(`${base}/main-branch`, {
      method: "PUT", headers, body: JSON.stringify({ mainBranch })
    });
    const missing = "http://127.0.0.1:4000/api/workspaces/missing";
    expect((await app.request(`${missing}/branches`, { headers })).status).toBe(404);
    expect((await change("main", missing)).status).toBe(404);
    const list = await app.request(`${url}/branches`, { headers });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ branches: ["dev", "main"] });
    expect((await change(42)).status).toBe(400);
    expect((await change("missing")).status).toBe(400);
    const task = repo.createTask({ workspaceId: workspace.id, prompt: "p" });
    const updated = await change("main");
    // A task that has not started yet keeps the base it was created on.
    expect(repo.getTask(task.id)?.baseBranch).toBe("dev");
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual(repo.getWorkspace(workspace.id));
    repo.setTaskWorktree(task.id, path.join(workspace.rootPath, "task"), "acp/task");
    expect((await change("dev")).status).toBe(200);
    expect(repo.getWorkspace(workspace.id)?.mainBranch).toBe("dev");
    expect(repo.getTask(task.id)?.baseBranch).toBe("dev");
  } finally {
    db.close();
  }
});

it("searches up to 20 allowed workspace files and rejects unknown workspaces", async () => {
  const f = createFixture();
  try {
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const search = (id: string, query: string) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${id}/files?q=${query}`, { headers: f.headers });
    expect((await search("missing", "app")).status).toBe(404);

    const root = f.workspace.rootPath;
    fs.writeFileSync(path.join(root, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [app-private.ts]\n");
    fs.writeFileSync(path.join(root, "app-private.ts"), "");
    fs.mkdirSync(path.join(root, "src"));
    for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(root, "src", `app${i}.ts`), "");
    const response = await search(f.workspace.id, "app");
    expect(response.status).toBe(200);
    const { files } = await response.json();
    expect(files).toHaveLength(20);
    expect(files[0]).toBe("src/app0.ts");
    expect(await (await search(f.workspace.id, "private")).json()).toEqual({ files: [] });
  } finally {
    f.db.close();
  }
});

it("resolves workspace file references and validates the dropped paths", async () => {
  const f = createFixture();
  try {
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const post = (id: string, paths: unknown) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${id}/file-refs`, {
        method: "POST", headers: f.headers, body: JSON.stringify({ paths })
      });
    const { id, rootPath } = f.workspace;
    const file = path.join(rootPath, "a.txt");
    const denied = path.join(rootPath, "private.txt");
    fs.writeFileSync(path.join(rootPath, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [private.txt]\n");
    fs.writeFileSync(denied, "");
    const response = await post(id, [file, denied]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      refs: ["@a.txt"], outside: [], refused: [{ path: denied, reason: "private" }]
    });
    expect((await post("missing", [file])).status).toBe(404);
    expect((await post(id, [file, 42])).status).toBe(400);
    expect((await post(id, ["relative.txt"])).status).toBe(400);
  } finally {
    f.db.close();
  }
});

it("offers to upload dropped files missing from the worker base branch", async () => {
  const f = createFixture();
  try {
    const { rootPath, id } = f.workspace;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: rootPath });
    fs.writeFileSync(path.join(rootPath, ".gitignore"), "build.log\n");
    const ignored = path.join(rootPath, "build.log");
    const branchOnly = path.join(rootPath, "branch.md");
    const untracked = path.join(rootPath, "draft.md");
    git("switch", "-c", "other");
    fs.writeFileSync(ignored, "log");
    fs.writeFileSync(branchOnly, "branch notes");
    fs.writeFileSync(untracked, "draft");
    git("add", "branch.md");
    git("commit", "-m", "add branch notes");

    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const response = await app.request(`http://127.0.0.1:4000/api/workspaces/${id}/file-refs`, {
      method: "POST", headers: f.headers, body: JSON.stringify({ paths: [ignored, branchOnly, untracked] })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ refs: [], outside: [ignored, branchOnly, untracked], refused: [] });
  } finally {
    f.db.close();
  }
});

it("resolves local source files for chat and checks the worker base branch for tasks", async () => {
  const f = createFixture();
  try {
    const { rootPath, id } = f.workspace;
    const draft = path.join(rootPath, "draft file.ts");
    const denied = path.join(rootPath, "private.ts");
    fs.writeFileSync(draft, "export {}");
    fs.writeFileSync(denied, "");
    fs.writeFileSync(path.join(rootPath, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [private.ts]\n");

    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const post = (destination: string) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${id}/file-refs`, {
        method: "POST", headers: f.headers, body: JSON.stringify({ paths: [draft, denied], destination })
      });
    const refused = [{ path: denied, reason: "private" }];
    const chat = await post("chat");
    expect(chat.status).toBe(200);
    expect(await chat.json()).toEqual({ refs: ['@"draft file.ts"'], outside: [], refused });
    const worker = await post("worker");
    expect(worker.status).toBe(200);
    expect(await worker.json()).toEqual({ refs: [], outside: [draft], refused });
    expect((await post("unknown")).status).toBe(400);
  } finally {
    f.db.close();
  }
});

it("quotes dropped workspace references with spaces", async () => {
  const f = createFixture();
  try {
    const { rootPath, id } = f.workspace;
    const file = path.join(rootPath, "release notes.md");
    fs.writeFileSync(file, "notes");
    execFileSync("git", ["add", "release notes.md"], { cwd: rootPath });
    execFileSync("git", ["commit", "-m", "add release notes"], { cwd: rootPath });

    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const response = await app.request(`http://127.0.0.1:4000/api/workspaces/${id}/file-refs`, {
      method: "POST", headers: f.headers, body: JSON.stringify({ paths: [file] })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ refs: ['@"release notes.md"'], outside: [], refused: [] });
  } finally {
    f.db.close();
  }
});

describe("Vault routes", () => {
  it("gets and updates Vault config, validates input, and reports unavailable service", async () => {
    const f = createFixture();
    const config = VaultConfigSchema.parse({});
    const updated = { ...config, sharedFolders: ["Shared"] };
    const getConfig = vi.fn(() => config);
    const updateConfig = vi.fn().mockResolvedValueOnce(updated)
      .mockRejectedValueOnce(Object.assign(new Error("Invalid Vault root"), { code: "BAD_REQUEST" }));
    const vaultSync = { getConfig, updateConfig } as unknown as VaultSyncService;
    const url = "http://127.0.0.1:4000/api/vault/config";
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f), vaultSync });
    const put = (body: unknown) => app.request(url, { method: "PUT", headers: f.headers, body: JSON.stringify(body) });
    try {
      const get = await app.request(url, { headers: f.headers });
      expect(get.status).toBe(200);
      expect(await get.json()).toEqual({ config });
      expect(getConfig).toHaveBeenCalledOnce();

      expect((await put({ sharedFolders: 42 })).status).toBe(400);
      expect(updateConfig).not.toHaveBeenCalled();
      const response = await put({ sharedFolders: ["Shared"] });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ config: updated });
      expect(updateConfig).toHaveBeenCalledWith({ sharedFolders: ["Shared"] });
      const error = await put({ rootPath: "missing" });
      expect(error.status).toBe(400);
      expect(await error.json()).toEqual({ error: "Invalid Vault root" });

      const { app: withoutVault } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
      const unavailable = await withoutVault.request(url, { headers: f.headers });
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({ error: "Vault sync unavailable" });
    } finally {
      f.db.close();
    }
  });

  it("validates, persists, and broadcasts workspace Vault mappings", async () => {
    const f = createFixture();
    const { app, injectWebSocket } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    injectWebSocket(server);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${f.token}`);
    const messages: unknown[] = [];
    socket.on("message", (message) => messages.push(JSON.parse(message.toString())));
    const put = (vaultSubpath: string | null, id = f.workspace.id) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${id}/vault`, {
        method: "PUT", headers: f.headers, body: JSON.stringify({ vaultSubpath })
      });
    try {
      await once(socket, "open");
      const vaultSubpath = "🏰 300-Projects/demo";
      const response = await put(vaultSubpath);
      expect(response.status).toBe(200);
      const { workspace } = await response.json();
      expect(workspace.vaultSubpath).toBe(vaultSubpath);
      expect(f.repo.getWorkspace(f.workspace.id)).toEqual(workspace);
      await vi.waitFor(() => expect(messages).toContainEqual({ kind: "workspace.updated", workspace }));

      const forbidden = await put(".obsidian");
      expect(forbidden.status).toBe(403);
      expect(await forbidden.json()).toEqual({ error: "Protected vault folders cannot be mapped." });
      expect((await put("..")).status).toBe(400);
      expect((await put(vaultSubpath, "missing")).status).toBe(404);
      expect(f.repo.getWorkspace(f.workspace.id)?.vaultSubpath).toBe(vaultSubpath);
      const cleared = await put(null);
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ workspace: { vaultSubpath: null } });
      expect(f.repo.getWorkspace(f.workspace.id)?.vaultSubpath).toBeNull();
    } finally {
      socket.terminate();
      server.close();
      f.db.close();
    }
  });

  it("lists, proposes, applies, discards, and undoes Vault syncs", async () => {
    const f = createFixture();
    const id = "sync-id";
    const sync = VaultSyncRecordSchema.parse({
      id, workspaceId: f.workspace.id, status: "pending_review", mode: "preview", vaultSubpath: "Projects/demo",
      summary: "Update notes", createdAt: "2026-12-29T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z"
    });
    const listSyncs = vi.fn(() => [sync]);
    const proposeForTask = vi.fn().mockResolvedValue(sync);
    const applied = { ...sync, status: "applied" };
    const discarded = { ...sync, status: "discarded" };
    const undone = { ...sync, status: "undone" };
    const applySync = vi.fn().mockResolvedValue(applied);
    const discardSync = vi.fn(() => discarded);
    const undoSync = vi.fn().mockResolvedValue(undone);
    const vaultSync = { listSyncs, proposeForTask, applySync, discardSync, undoSync } as unknown as VaultSyncService;
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f), vaultSync });
    const workspaceVault = `/api/workspaces/${f.workspace.id}/vault`;
    const send = (url: string, method = "GET", body?: string) =>
      app.request(`http://127.0.0.1:4000${url}`, { method, headers: f.headers, body });
    try {
      expect((await send("/api/workspaces/missing/vault/syncs")).status).toBe(404);
      expect((await send("/api/workspaces/missing/vault/sync", "POST")).status).toBe(404);
      const list = await send(`${workspaceVault}/syncs`);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ syncs: [sync] });
      expect(listSyncs).toHaveBeenCalledWith(f.workspace.id);

      expect((await send(`${workspaceVault}/sync`, "POST", "{")).status).toBe(400);
      expect((await send(`${workspaceVault}/sync`, "POST", JSON.stringify({ mode: "invalid" }))).status).toBe(400);
      expect(proposeForTask).not.toHaveBeenCalled();
      for (const input of [{}, { taskId: "task-id", mode: "preview" }]) {
        const response = await send(`${workspaceVault}/sync`, "POST", input.taskId ? JSON.stringify(input) : undefined);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ sync });
        expect(proposeForTask).toHaveBeenLastCalledWith(f.workspace.id, input);
      }

      for (const [action, method, result] of [
        ["apply", applySync, applied], ["discard", discardSync, discarded], ["undo", undoSync, undone]
      ] as const) {
        const response = await send(`/api/vault/syncs/${id}/${action}`, "POST");
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ sync: result });
        expect(method).toHaveBeenCalledWith(id);
      }
      undoSync.mockRejectedValueOnce(Object.assign(new Error("Sync not found"), { code: "NOT_FOUND" }));
      const error = await send("/api/vault/syncs/missing/undo", "POST");
      expect(error.status).toBe(404);
      expect(await error.json()).toEqual({ error: "Sync not found" });
    } finally {
      f.db.close();
    }
  });
});

describe("PUT /api/workspaces/:id/attached-folders", () => {
  it("persists the validated folders and broadcasts workspace.updated", async () => {
    const f = createFixture();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "acp-attachment-"));
    tmpDirs.push(folder);
    const { app, injectWebSocket } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    injectWebSocket(server);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${f.token}`);
    const messages: unknown[] = [];
    socket.on("message", (message) => messages.push(JSON.parse(message.toString())));
    try {
      await once(socket, "open");
      const response = await app.request(`http://127.0.0.1:4000/api/workspaces/${f.workspace.id}/attached-folders`, {
        method: "PUT",
        headers: f.headers,
        body: JSON.stringify({ folders: [{ path: folder, label: "Docs" }] })
      });
      expect(response.status).toBe(200);
      const { workspace } = await response.json();
      expect(workspace.attachedFolders).toEqual([
        { id: expect.any(String), path: fs.realpathSync.native(folder), label: "Docs", access: "read-only" }
      ]);
      expect(f.repo.getWorkspace(f.workspace.id)).toEqual(workspace);
      await vi.waitFor(() => expect(messages).toContainEqual({ kind: "workspace.updated", workspace }));
    } finally {
      socket.terminate();
      server.close();
      f.db.close();
    }
  });

  it("rejects missing workspaces, forbidden paths, and invalid folder lists", async () => {
    const f = createFixture();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "acp-attachment-"));
    tmpDirs.push(folder);
    const nested = path.join(folder, "nested");
    fs.mkdirSync(nested);
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const put = (body: unknown, workspaceId = f.workspace.id) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${workspaceId}/attached-folders`, {
        method: "PUT", headers: f.headers, body: JSON.stringify(body)
      });

    try {
      expect((await put({ folders: [] }, "missing")).status).toBe(404);
      expect((await put({ folders: [{ path: f.dataDir }] })).status).toBe(403);
      expect((await put({ folders: [{ path: 42 }] })).status).toBe(400);
      expect((await put({ folders: [{ path: path.join(folder, "missing") }] })).status).toBe(400);
      expect((await put({ folders: [{ path: folder }, { path: folder }] })).status).toBe(400);
      expect((await put({ folders: [{ path: folder }, { path: nested }] })).status).toBe(400);
      expect(f.repo.getWorkspace(f.workspace.id)?.attachedFolders).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  it("allows removing one deleted folder while another deleted folder stays attached", async () => {
    const f = createFixture();
    const first = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-del-a-")));
    const second = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-del-b-")));
    const { app } = createDaemonApp({ ...f, orchestrator: new RunOrchestrator(f) });
    const put = (folders: unknown[]) =>
      app.request(`http://127.0.0.1:4000/api/workspaces/${f.workspace.id}/attached-folders`, {
        method: "PUT", headers: f.headers, body: JSON.stringify({ folders })
      });
    try {
      expect((await put([{ path: first, label: "First" }, { path: second, label: "Second" }])).status).toBe(200);
      fs.rmSync(first, { recursive: true, force: true });
      fs.rmSync(second, { recursive: true, force: true });
      const res = await put([{ path: second, label: "Second" }]);
      expect(res.status).toBe(200);
      expect(f.repo.getWorkspace(f.workspace.id)?.attachedFolders.map((entry) => entry.label)).toEqual(["Second"]);
      // Upgrading a retained missing folder to read-write still revalidates and fails.
      expect((await put([{ path: second, label: "Second", access: "read-write" }])).status).toBe(400);
    } finally {
      f.db.close();
    }
  });
});

describe("broadcastWithBackpressure", () => {
  it("drops run.chunk for slow sockets, throttles resync.required, and forwards control frames", () => {
    const slow: string[] = [];
    const fast: string[] = [];
    const sockets = new Set([
      { raw: { bufferedAmount: MAX_WS_BUFFERED_BYTES + 1 }, send: (d: string) => void slow.push(d) },
      { raw: { bufferedAmount: 0 }, send: (d: string) => void fast.push(d) }
    ]);
    const chunk = { kind: "run.chunk", taskId: "t1", runId: "r1", stream: "stdout", line: "x", offset: 0 } as const;
    broadcastWithBackpressure(sockets, chunk);
    broadcastWithBackpressure(sockets, chunk);
    broadcastWithBackpressure(sockets, { kind: "providers.synced", providers: [] });

    expect(slow.map((d) => JSON.parse(d))).toEqual([
      { kind: "resync.required", taskId: "t1", runId: "r1" },
      { kind: "providers.synced", providers: [] }
    ]);
    expect(fast.map((d) => (JSON.parse(d) as { kind: string }).kind)).toEqual([
      "run.chunk",
      "run.chunk",
      "providers.synced"
    ]);
  });
});

describe("Daemon Phase 1A routes", () => {
  it("forwards quota inbox continuation choices and returns the updated item and task", async () => {
    const f = createFixture();
    try {
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
      const item = f.repo.createInboxItem({ taskId: task.id, kind: "quota_reached", title: "Quota reached", detail: "" });
      const orchestrator = new RunOrchestrator(f);
      const { app } = createDaemonApp({ ...f, orchestrator });
      const send = (input: unknown) => app.request(`http://127.0.0.1:4000/api/inbox/${item.id}/resolve`, {
        method: "POST", headers: f.headers, body: JSON.stringify(input)
      });
      expect((await send({ decision: "approved" })).status).toBe(400);
      expect(f.repo.getInboxItem(item.id)?.status).toBe("pending");

      const choice = { mode: "auto" };
      const resume = vi.spyOn(orchestrator, "resolveInboxItem").mockImplementation(async () => ({
        item: f.repo.resolveInboxItem(item.id, "approved")!, task
      }));
      const response = await send({ decision: "approved", selection: choice, note: "resume" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ item: { id: item.id, status: "approved" }, task: { id: task.id } });
      expect(resume).toHaveBeenCalledWith(item.id, "approved", "resume", choice, undefined);
      expect((await send({ decision: "approved", selection: choice })).status).toBe(409);
      expect(resume).toHaveBeenCalledTimes(1);
    } finally {
      f.db.close();
    }
  });

  it("upgrades a task when approving permission and rejects upgrades for other resolutions", async () => {
    const f = createFixture();
    try {
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", permissionMode: "ask" });
      f.repo.setTaskWorktree(task.id, f.workspace.rootPath, "acp/test");
      const orchestrator = new RunOrchestrator(f);
      const { app } = createDaemonApp({ ...f, orchestrator });
      vi.spyOn(orchestrator as unknown as { continueInboxRun: (item: InboxItem) => Promise<void> }, "continueInboxRun")
        .mockResolvedValue(undefined);
      const permission = orchestrator.openInbox(task.id, null, "permission", "Permission required", "", {});
      const other = orchestrator.openInbox(task.id, null, "doom_loop", "Circuit breaker tripped", "", {});
      const send = (item: InboxItem, decision: "approved" | "rejected") =>
        app.request(`http://127.0.0.1:4000/api/inbox/${item.id}/resolve`, {
          method: "POST", headers: f.headers, body: JSON.stringify({ decision, switchToFullAuto: true })
        });

      expect((await send(permission, "rejected")).status).toBe(400);
      expect((await send(other, "approved")).status).toBe(400);
      expect(f.repo.getInboxItem(permission.id)?.status).toBe("pending");
      expect(f.repo.getInboxItem(other.id)?.status).toBe("pending");
      expect(f.repo.getTask(task.id)?.permissionMode).toBe("ask");

      const response = await send(permission, "approved");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        item: { id: permission.id, status: "approved" }, task: { id: task.id, permissionMode: "full_auto" }
      });
      expect((await send(permission, "approved")).status).toBe(409);
    } finally {
      f.db.close();
    }
  });

  it("requires a complete continuation request and returns the updated chat or spec", async () => {
    const f = createFixture();
    try {
      const orchestrator = new RunOrchestrator(f);
      const session = f.repo.createChatSession({ workspaceId: f.workspace.id });
      const spec = f.repo.createArtifact({ workspaceId: f.workspace.id, taskId: null, kind: "spec", title: "Spec",
        payload: { status: "running", request: "p" } });
      const continueTurn = vi.fn().mockResolvedValueOnce(session);
      const continueSpec = vi.fn().mockResolvedValueOnce(spec);
      const { app } = createDaemonApp({
        ...f, orchestrator,
        leadChat: { continueTurn } as unknown as LeadChatOrchestrator,
        specEngine: { continueSpec } as unknown as SpecEngine
      });
      const input = { pauseId: "pause-1", revision: 1, selection: pinnedWorker };
      for (const { url, id, body, resume } of [
        { url: "chats", id: session.id, body: { session }, resume: continueTurn },
        { url: "specs", id: spec.id, body: { spec }, resume: continueSpec }
      ]) {
        const send = (value: unknown, resourceId = id) => app.request(`http://127.0.0.1:4000/api/${url}/${resourceId}/continue`, {
          method: "POST", headers: f.headers, body: JSON.stringify(value)
        });
        expect((await send({ pauseId: "pause-1", revision: 1 })).status).toBe(400);
        expect((await send({ ...input, workspaceId: "unrecognized" })).status).toBe(400);
        expect(resume).not.toHaveBeenCalled();
        const continued = await send(input);
        expect(continued.status).toBe(200);
        expect(await continued.json()).toEqual(body);
        expect(resume).toHaveBeenCalledWith(id, input);
        resume.mockRejectedValueOnce(Object.assign(new Error("Already continued"), { code: "CONFLICT" }));
        expect((await send(input)).status).toBe(409);
        resume.mockRejectedValueOnce(Object.assign(new Error("Missing"), { code: "NOT_FOUND" }));
        expect((await send(input, "missing")).status).toBe(404);
      }
    } finally {
      f.db.close();
    }
  });

  it("applies versioned task and spec selection patches and rejects missing revisions and stale writes", async () => {
    const f = createFixture();
    const configPath = path.join(f.dataDir, "providers.yaml");
    fs.writeFileSync(configPath, `version: 1
memberships:
  - { id: claude-b, adapter: claude-code, label: Claude, binary: claude, priority: 1 }
errorRules: {}
`);
    const providerPool = new ProviderPool(f.repo, new ProvidersConfigLoader(configPath));
    const orchestrator = new RunOrchestrator({ ...f, providerPool });
    const specEngine = new SpecEngine({ ...f, providerPool });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
    const spec = f.repo.createArtifact({ workspaceId: f.workspace.id, taskId: null, kind: "spec", title: "Design",
      payload: { status: "awaiting_approval", request: "design" } });
    const { app } = createDaemonApp({ ...f, providerPool, orchestrator, specEngine });
    const patch = (resource: string, id: string, input: unknown) => app.request(
      `http://127.0.0.1:4000/api/${resource}/${id}/selection`,
      { method: "PATCH", headers: f.headers, body: JSON.stringify(input) });
    try {
      for (const [resource, id, key] of [["tasks", task.id, "task"], ["specs", spec.id, "spec"]] as const) {
        expect((await patch(resource, id, { selection: pinnedWorker })).status).toBe(400);
        expect((await patch(resource, "missing", { selection: pinnedWorker, revision: 0 })).status).toBe(404);
        const response = await patch(resource, id, { selection: pinnedWorker, revision: 0 });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ [key]: { id } });
        expect((await patch(resource, id, { selection: { mode: "auto" }, revision: 0 })).status).toBe(409);
      }
      expect(f.repo.models.readTask(task.id)).toMatchObject({ selection: pinnedWorker, revision: 1 });
      expect(f.repo.getArtifact(spec.id)?.payload.selectionState).toMatchObject({ selection: pinnedWorker, revision: 1 });
    } finally {
      f.db.close();
    }
  });

  it("creates, lists and approves specs, rejecting a foreign chat session", async () => {
    const f = createFixture();
    const other = f.repo.createWorkspace({ name: "o", rootPath: path.join(f.dataDir, "other") });
    const foreign = f.repo.createChatSession({ workspaceId: other.id }).id;
    const spec = { id: "art_1", payload: { status: "running" } };
    const specEngine = {
      start: vi.fn().mockReturnValue(spec),
      approve: vi.fn().mockImplementation(() => { throw Object.assign(new Error("red flag"), { code: "CONFLICT" }); })
    };
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator, specEngine: specEngine as unknown as SpecEngine });
    const send = (url: string, body?: unknown) => app.request(`http://127.0.0.1:4000${url}`, {
      method: body === undefined ? "GET" : "POST",
      headers: f.headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const base = `/api/workspaces/${f.workspace.id}/specs`;

    expect((await send(base, { request: "x", chatSessionId: foreign })).status).toBe(404);
    expect((await send(base, {})).status).toBe(400);
    expect((await send("/api/workspaces/nope/specs", { request: "x" })).status).toBe(404);
    expect(specEngine.start).not.toHaveBeenCalled();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id, workerSelection: pinnedWorker });
    const selection = { mode: "auto" };
    const created = await send(base, { request: "x", chatSessionId: chat.id, selection });
    expect(created.status).toBe(202);
    expect(await created.json()).toEqual({ spec });
    expect(specEngine.start).toHaveBeenCalledWith(f.workspace, expect.objectContaining({ chatSessionId: chat.id, selection }));
    expect(await (await send(base)).json()).toEqual({ specs: [] });
    expect((await send("/api/specs/art_1/approve", { resolutions: {} })).status).toBe(409);
    f.db.close();
  });

  it("shuts down only for the API token and only while nothing is running", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const specEngine = { isActive: false };
    const vaultSync = { isActive: false };
    const leadChat = { isActive: false };
    const mergeQueue = { isActive: false };
    const ptyManager = { isActive: false };
    const mcpTokens = { worker: "a".repeat(64), lead: "b".repeat(64) };
    const onShutdown = vi.fn();
    const { app } = createDaemonApp({ ...f, orchestrator, mcpTokens, onShutdown,
      specEngine: specEngine as unknown as SpecEngine,
      vaultSync: vaultSync as unknown as VaultSyncService,
      leadChat: leadChat as unknown as LeadChatOrchestrator,
      mergeQueue: mergeQueue as unknown as MergeQueue,
      ptyManager: ptyManager as unknown as PtyTerminalManager });
    const send = (url: string, method = "POST", headers: Record<string, string> = f.headers) =>
      app.request(`http://127.0.0.1:4000${url}`, { method, headers });

    const { version } = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(await (await send("/health", "GET")).json()).toMatchObject({ ok: true, version });

    for (const secret of Object.values(mcpTokens)) {
      const scoped = scopeMcpToken(secret, new URLSearchParams());
      expect((await send("/api/shutdown", "POST", { ...f.headers, Authorization: `Bearer ${scoped}` })).status).toBe(401);
    }

    let finish = () => {};
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
    const running = orchestrator.runExclusive(task.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    expect((await send("/api/shutdown")).status).toBe(409);
    finish();
    await running;
    for (const component of [specEngine, vaultSync, leadChat, mergeQueue, ptyManager]) {
      component.isActive = true;
      expect((await send("/api/shutdown")).status).toBe(409);
      component.isActive = false;
    }

    // A task start has no row yet while it is being prepared.
    let started = () => {};
    vi.spyOn(orchestrator, "startTask").mockReturnValue(new Promise((_, reject) => { started = () => reject(new Error("x")); }));
    const start = app.request("http://127.0.0.1:4000/api/tasks", {
      method: "POST", headers: f.headers, body: JSON.stringify({ workspaceId: f.workspace.id, prompt: "p" })
    });
    await vi.waitFor(() => expect(orchestrator.startTask).toHaveBeenCalled());
    expect((await send("/api/shutdown")).status).toBe(409);
    started();
    await start;
    expect(onShutdown).not.toHaveBeenCalled();

    expect((await send("/api/shutdown")).status).toBe(200);
    expect(onShutdown).toHaveBeenCalledOnce();
    // Work accepted from here on would be killed.
    expect((await send("/api/tasks")).status).toBe(503);
    f.db.close();
  });

  it("reports unreadable changes only for unfinished tasks with a worktree", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
    const read = async () => {
      const res = await app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, { headers: f.headers });
      expect(res.status).toBe(200);
      return await res.json() as { diffError?: string };
    };
    const getDiff = vi.spyOn(f.worktreeManager, "getDiff").mockRejectedValueOnce(new Error("boom"));
    try {
      const queuedBody = await read();
      expect(queuedBody.diffError).toBeUndefined();
      expect(getDiff).not.toHaveBeenCalled();

      f.repo.setTaskWorktree(task.id, path.join(f.dataDir, "missing"), "task-branch");
      f.repo.updateTaskStatus(task.id, "ready_to_merge");
      const body = await read();
      expect(body.diffError).toBe("The changes could not be read: boom");

      f.repo.updateTaskStatus(task.id, "done");
      getDiff.mockRejectedValueOnce(new Error("missing"));
      const staleDoneBody = await read();
      expect(staleDoneBody.diffError).toBeUndefined();
      expect(getDiff).toHaveBeenCalledTimes(2);

      f.repo.clearTaskWorktree(task.id);
      const doneBody = await read();
      expect(doneBody.diffError).toBeUndefined();
      expect(getDiff).toHaveBeenCalledTimes(2);
    } finally {
      getDiff.mockRestore();
      f.db.close();
    }
  });

  it("lists inbox items, returns task artifacts in detail, and rejects double resolution", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", profile: "quick_fix" });
    const inbox = f.repo.createInboxItem({
      taskId: task.id,
      kind: "permission",
      title: "Approve action",
      detail: "safe action",
      payload: { fingerprint: "fp" }
    });
    f.repo.createArtifact({
      taskId: task.id,
      kind: "evidence_bundle",
      title: "Evidence",
      payload: { checks: [], audit: null, riskyFiles: [], diffLineCount: 0 }
    });
    const send = (method: string, url: string, body?: unknown) =>
      app.request(`http://127.0.0.1:4000${url}`, {
        method,
        headers: f.headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });

    const pending = await send("GET", "/api/inbox?status=pending");
    expect(pending.status).toBe(200);
    expect(((await pending.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id)).toContain(inbox.id);

    const artifacts = await send("GET", `/api/tasks/${task.id}/artifacts`);
    expect(artifacts.status).toBe(200);
    expect(((await artifacts.json()) as { artifacts: unknown[] }).artifacts).toHaveLength(1);

    const detail = await send("GET", `/api/tasks/${task.id}`);
    expect(detail.status).toBe(200);
    expect((await detail.json()) as { artifacts: unknown[]; inboxItems: unknown[] }).toMatchObject({
      artifacts: expect.any(Array),
      inboxItems: expect.any(Array)
    });

    const resolved = await send("POST", `/api/inbox/${inbox.id}/resolve`, { decision: "rejected", note: "No" });
    expect(resolved.status).toBe(200);
    const duplicate = await send("POST", `/api/inbox/${inbox.id}/resolve`, { decision: "approved" });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { error: string }).error).toContain("already resolved");
    const remaining = await send("GET", "/api/inbox?status=pending");
    expect((await remaining.json()) as { items: unknown[] }).toEqual({ items: [] });
    expect((await send("POST", "/api/inbox/missing/resolve", { decision: "approved" })).status).toBe(404);
    f.db.close();
  });

  it("runs manual verification and returns the persisted artifact", async () => {
    const f = createFixture();
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", profile: "quick_fix" });
    const artifact = f.repo.createArtifact({
      taskId: task.id,
      kind: "evidence_bundle",
      title: "Evidence",
      payload: { checks: [], audit: null, riskyFiles: [], diffLineCount: 0 }
    });
    const orchestrator = {
      setBroadcaster: () => undefined,
      runManualVerify: async () => artifact
    } as unknown as RunOrchestrator;
    const { app } = createDaemonApp({ ...f, orchestrator });
    const response = await app.request(`http://127.0.0.1:4000/api/tasks/${task.id}/verify`, {
      method: "POST",
      headers: f.headers
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { artifact: { id: string } }).artifact.id).toBe(artifact.id);
    f.db.close();
  });

  it("hands the chosen skills to the preview and the start of a task", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator(f);
    const skills = [{ scope: "global" as const, name: "mine" }];
    const preview = vi.spyOn(orchestrator, "previewDryRun").mockRejectedValue(new Error("no"));
    const start = vi.spyOn(orchestrator, "startOrQueue").mockRejectedValue(new Error("no"));
    const { app } = createDaemonApp({ ...f, orchestrator });
    for (const url of ["/api/tasks/dry-run", "/api/tasks"]) {
      const body = JSON.stringify({ workspaceId: f.workspace.id, prompt: "p", skills });
      expect((await app.request(`http://127.0.0.1:4000${url}`, { method: "POST", headers: f.headers, body })).status).toBe(400);
    }
    expect(preview).toHaveBeenCalledWith(f.workspace, expect.objectContaining({ skills }), true);
    expect(start).toHaveBeenCalledWith(f.workspace, "p", expect.objectContaining({ skills }));
    f.db.close();
  });

  it("preview and launch agree for an explicit Auto over chat defaults", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator(f);
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id, workerSelection: pinnedWorker });
    const preview = vi.spyOn(orchestrator, "previewDryRun").mockRejectedValue(new Error("no"));
    const launch = vi.spyOn(orchestrator, "startOrQueue").mockRejectedValue(new Error("no"));
    const { app } = createDaemonApp({ ...f, orchestrator });
    const input = { workspaceId: f.workspace.id, prompt: "p", chatSessionId: chat.id, selection: { mode: "auto" } };

    for (const endpoint of ["/api/tasks/dry-run", "/api/tasks"]) {
      await app.request(`http://127.0.0.1:4000${endpoint}`, { method: "POST", headers: f.headers, body: JSON.stringify(input) });
    }

    const options = expect.objectContaining({ chatSessionId: chat.id, selection: input.selection });
    expect(preview).toHaveBeenCalledWith(f.workspace, options, true);
    expect(launch).toHaveBeenCalledWith(f.workspace, input.prompt, options);
    f.db.close();
  });

  it("rejects legacy overrides, foreign chats and stale pins before creating a task", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator(f);
    const ownChat = f.repo.createChatSession({ workspaceId: f.workspace.id, workerSelection: pinnedWorker });
    const other = f.repo.createWorkspace({ name: "other", rootPath: path.join(f.dataDir, "other") });
    const foreignChat = f.repo.createChatSession({ workspaceId: other.id });
    const { app } = createDaemonApp({ ...f, orchestrator });
    const input = { workspaceId: f.workspace.id, prompt: "p", chatSessionId: ownChat.id };

    for (const endpoint of ["/api/tasks/dry-run", "/api/tasks"]) {
      const post = (options: Partial<typeof input> & Record<string, unknown>) => app.request(`http://127.0.0.1:4000${endpoint}`, {
        method: "POST", headers: f.headers, body: JSON.stringify({ ...input, ...options })
      });
      expect((await post({ selection: { mode: "pinned" } })).status).toBe(400);
      expect((await post({ membershipId: "codex-a" })).status).toBe(400);
      expect((await post({ chatSessionId: foreignChat.id, selection: { mode: "auto" } })).status).toBe(404);
      expect((await post({})).status).toBe(409);
    }

    expect(f.repo.listTasks()).toEqual([]);
    f.db.close();
  });

  it("hands the chosen skills to a note for a running task", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator(f);
    const skills = [{ scope: "global" as const, name: "mine" }];
    const steer = vi.spyOn(orchestrator, "steerTask").mockRejectedValue(Object.assign(new Error("no room"), { code: "BAD_REQUEST" }));
    const { app } = createDaemonApp({ ...f, orchestrator });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
    const send = () => app.request(`http://127.0.0.1:4000/api/tasks/${task.id}/steer`,
      { method: "POST", headers: f.headers, body: JSON.stringify({ instruction: "go", skills, selection: pinnedWorker }) });
    expect((await send()).status).toBe(400);
    expect(steer).toHaveBeenCalledWith(task.id, "go", skills, pinnedWorker);
    steer.mockRejectedValue(new Error("no active run"));
    expect((await send()).status).toBe(409);
    f.db.close();
  });

  it("serves providers and a deterministic dry-run preview, and validates steer/reset input", async () => {
    const f = createFixture();
    const configPath = path.join(f.dataDir, "providers.yaml");
    const membership = (id: string, adapter: string, priority: number) =>
      `  - { id: ${id}, adapter: ${adapter}, label: ${id}, binary: ${adapter}, priority: ${priority} }\n`;
    fs.writeFileSync(
      configPath,
      `version: 1\nmemberships:\n${membership("codex-a", "codex-cli", 1)}${membership("claude-b", "claude-code", 2)}errorRules: {}\n`,
      "utf8"
    );
    const providerPool = new ProviderPool(f.repo, new ProvidersConfigLoader(configPath));
    const orchestrator = new RunOrchestrator({
      repo: f.repo,
      worktreeManager: f.worktreeManager,
      dataDir: f.dataDir,
      providerPool
    });
    const { app } = createDaemonApp({ ...f, orchestrator, providerPool });
    const post = (url: string, body?: unknown) =>
      app.request(`http://127.0.0.1:4000${url}`, {
        method: "POST",
        headers: f.headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });

    const providers = await app.request("http://127.0.0.1:4000/api/providers", { headers: f.headers });
    expect(((await providers.json()) as { providers: unknown[] }).providers).toHaveLength(2);

    providerPool.setModelEfforts({ "claude-code": { "claude-haiku-5-5": ["low", "high"] } });
    const catalog = await app.request("http://127.0.0.1:4000/api/model-catalog", { headers: f.headers });
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toContainEqual({
      accountId: "claude-b", adapter: "claude-code", backupAccountIds: ["codex-a"],
      models: expect.arrayContaining([{ model: "claude-haiku-5-5", efforts: ["low", "high"] }])
    });

    const preview = await post("/api/tasks/dry-run", { workspaceId: f.workspace.id, prompt: "p" });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      selectedMembershipId: "codex-a",
      fallbackOrder: ["claude-b"],
      capabilities: { supportsJsonStream: true }
    });
    expect((await post("/api/tasks/dry-run", {})).status).toBe(400);
    expect((await post("/api/tasks/dry-run", { workspaceId: "nope", prompt: "p" })).status).toBe(404);

    expect((await post("/api/providers/codex-a/reset-cooldown")).status).toBe(200);
    expect((await post("/api/providers/missing/reset-cooldown")).status).toBe(404);
    expect((await post("/api/tasks/nope/steer", {})).status).toBe(400);
    expect((await post("/api/tasks/nope/steer", { instruction: "go" })).status).toBe(404);
    f.db.close();
  });

  it("loads .acp.yaml and toggles allowBootstrapCommands only when the sync body asks", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator });
    const repoDir = createMockRepo();
    const configFile = path.join(repoDir, ".acp.yaml");
    const post = (url: string, body?: string) =>
      app.request(`http://127.0.0.1:4000${url}`, { method: "POST", headers: f.headers, body });
    const create = () => post("/api/workspaces", JSON.stringify({ name: "cfg", rootPath: repoDir }));

    fs.writeFileSync(configFile, "version: 2\n", "utf8");
    expect((await create()).status).toBe(400);

    fs.writeFileSync(configFile, "version: 1\n", "utf8");
    const created = await create();
    expect(created.status).toBe(201);
    const ws = (await created.json()) as { id: string; allowBootstrapCommands: boolean; acpConfig: unknown };
    expect(ws.allowBootstrapCommands).toBe(false);
    expect(ws.acpConfig).not.toBeNull();

    const sync = (body?: string) => post(`/api/workspaces/${ws.id}/sync-config`, body);
    expect((await sync(JSON.stringify({ allowBootstrapCommands: true }))).status).toBe(200);
    expect(f.repo.getWorkspace(ws.id)?.allowBootstrapCommands).toBe(true);

    fs.writeFileSync(configFile, "version: 1\nbootstrap:\n  link: [node_modules]\n", "utf8");
    expect((await sync()).status).toBe(200);
    expect(f.repo.getWorkspace(ws.id)?.allowBootstrapCommands).toBe(true);
    expect(f.repo.getWorkspace(ws.id)?.acpConfig?.bootstrap.link).toEqual(["node_modules"]);

    expect((await sync("{")).status).toBe(400);
    expect((await sync(JSON.stringify({ allowBootstrapCommands: "yes" }))).status).toBe(400);
    expect((await post("/api/workspaces/nope/sync-config")).status).toBe(404);
    f.db.close();
  });

  it("applies a suggestion with one request and the loader reloads", async () => {
    const f = createFixture();
    const file = path.join(f.dataDir, "routing.yaml");
    fs.writeFileSync(file, "version: 1\ntierModels: {}\nmatrix:\n  - maxScore: 10\n    tier: balanced\n    effort: medium\n");
    const routingConfigLoader = new RoutingConfigLoader(file);
    for (let i = 0; i < 8; i++) {
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
      const run = f.repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "log", membershipId: "m1" });
      f.repo.insights.saveRunRouting(run.id, { score: 5, tier: "balanced", effort: "medium" });
      f.repo.finishTaskRun(run.id, "failed", 1, { errorClass: "unknown" });
    }
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator, routingConfigLoader });
    const listed = await app.request("http://127.0.0.1:4000/api/routing/suggestions", { headers: f.headers });
    const body = (await listed.json()) as { suggestions: { maxScore: number; from: object; to: object }[]; totals: unknown[] };
    expect(body.totals).toEqual([
      { membershipId: "m1", runs: 8, units: 0, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } }
    ]);
    expect(body.suggestions).toHaveLength(1);
    const { maxScore, from, to } = body.suggestions[0]!;
    const apply = (payload: unknown) => app.request("http://127.0.0.1:4000/api/routing/suggestions/apply",
      { method: "POST", headers: f.headers, body: JSON.stringify(payload) });

    expect((await apply({ maxScore })).status).toBe(400);
    // Only what the service itself suggests can be applied.
    expect((await apply({ maxScore, from, to: { tier: "frontier", effort: "max" } })).status).toBe(409);
    expect((await apply({ maxScore, from, to })).status).toBe(200);
    expect(routingConfigLoader.getConfig().matrix[0]).toEqual({ maxScore: 10, tier: "balanced", effort: "high" });
    expect((await apply({ maxScore, from, to })).status).toBe(409);
    f.db.close();
  });

  it("serves diff file contents and protects both paths", async () => {
    const f = createFixture();
    try {
      const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
      const { app } = createDaemonApp({ ...f, orchestrator });
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
      const get = (query: string, id = task.id) =>
        app.request(`http://127.0.0.1:4000/api/tasks/${id}/diff/file?${query}`, { headers: f.headers });
      expect((await get("path=a.txt", "missing")).status).toBe(404);
      expect((await get("path=a.txt")).status).toBe(404);
      const { worktreePath, branchName } = await f.worktreeManager.createWorktree({
        repoPath: f.workspace.rootPath, baseBranch: "trunk", taskId: task.id, worktreeRoot: path.join(f.dataDir, "worktrees")
      });
      f.repo.setTaskWorktree(task.id, worktreePath, branchName);
      fs.writeFileSync(path.join(worktreePath, "a.txt"), "changed\n");
      const response = await get("path=a.txt");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ oldContents: "hello\n", newContents: "changed\n" });
      fs.writeFileSync(path.join(worktreePath, " spaced.txt"), "spaced\n");
      expect(await (await get("path=%20spaced.txt")).json()).toEqual({ oldContents: "", newContents: "spaced\n" });
      for (const query of ["", "path=../a.txt", "path=a.txt&oldPath=../a.txt", "path=%00", "path=/a.txt"]) {
        expect((await get(query)).status).toBe(400);
      }
      for (const query of ["path=.env", "path=a.txt&oldPath=.env.local", "path=cert.pem", "path=private.key"]) {
        const denied = await get(query);
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ error: "This file is protected and cannot be expanded." });
      }
      fs.writeFileSync(path.join(worktreePath, ".env.example"), "EXAMPLE=1\n");
      fs.writeFileSync(path.join(worktreePath, ".env.test.example"), "EXAMPLE=2\n");
      expect((await get("path=.env.example")).status).toBe(200);
      expect((await get("path=.env.test.example")).status).toBe(200);
      expect((await get("path=not-in-diff.txt")).status).toBe(404);
      expect((await get("path=a.txt&oldPath=.env.example")).status).toBe(404);
      fs.writeFileSync(path.join(f.workspace.rootPath, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [private.txt]\n");
      expect((await get("path=a.txt&oldPath=private.txt")).status).toBe(403);
      const secrets = path.join(worktreePath, "secrets");
      fs.mkdirSync(secrets);
      fs.writeFileSync(path.join(secrets, "private.txt"), "secret");
      fs.symlinkSync(secrets, path.join(worktreePath, "alias"), "junction");
      expect((await get("path=alias/private.txt")).status).toBe(403);
      const configFile = path.join(f.workspace.rootPath, ".acp.yaml");
      fs.writeFileSync(configFile, "version: 1\nenv:\n  template: sample.txt\n  target: secrets/custom.txt\n");
      fs.writeFileSync(path.join(secrets, "custom.txt"), "injected");
      for (const query of ["path=secrets/custom.txt", "path=alias/custom.txt", "path=a.txt&oldPath=secrets/custom.txt"]) {
        expect((await get(query)).status).toBe(403);
      }
      const gitDir = fs.readFileSync(path.join(worktreePath, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
      fs.writeFileSync(path.resolve(worktreePath, gitDir, "acp-bootstrapped"), JSON.stringify(["secrets/custom.txt", "cache"]));
      fs.writeFileSync(configFile, "version: 1\n");
      expect((await get("path=secrets/custom.txt")).status).toBe(403);
      expect((await get("path=alias/custom.txt")).status).toBe(403);
      expect((await get("path=cache/data.txt")).status).toBe(403);
      fs.symlinkSync(f.workspace.rootPath, path.join(worktreePath, "outside"), "junction");
      expect((await get("path=outside/a.txt")).status).toBe(403);
    } finally {
      f.db.close();
    }
  });

  it("creates, lists and updates diff comments", async () => {
    const f = createFixture();
    const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
    const { app } = createDaemonApp({ ...f, orchestrator });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", profile: "quick_fix" });
    const send = (method: string, url: string, body?: unknown) =>
      app.request(`http://127.0.0.1:4000${url}`, {
        method,
        headers: f.headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });

    const preflight = await app.request(`http://127.0.0.1:4000/api/tasks/${task.id}/comments/c1`, {
      method: "OPTIONS",
      headers: { Host: "127.0.0.1:4000", Origin: "http://localhost:5173" }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");

    const input = { filePath: "a.txt", startLine: 1, endLine: 1, body: "fix", triggerFix: false };
    expect((await send("POST", "/api/tasks/nope/comments", input)).status).toBe(404);
    expect((await send("POST", `/api/tasks/${task.id}/comments`, {})).status).toBe(400);
    const created = await send("POST", `/api/tasks/${task.id}/comments`, input);
    expect(created.status).toBe(201);
    const { comment } = (await created.json()) as { comment: { id: string } };

    const detail = await send("GET", `/api/tasks/${task.id}`);
    expect(((await detail.json()) as { comments: Array<{ id: string }> }).comments.map((c) => c.id)).toEqual([
      comment.id
    ]);

    const patched = await send("PATCH", `/api/tasks/${task.id}/comments/${comment.id}`, { status: "resolved" });
    expect(patched.status).toBe(200);
    expect(f.repo.getDiffComment(comment.id)?.status).toBe("resolved");
    expect((await send("PATCH", `/api/tasks/other/comments/${comment.id}`, { status: "open" })).status).toBe(404);
    f.db.close();
  });

  it("opens /ws/terminal only for a worktree inside dataDir/worktrees", async () => {
    const f = createFixture();
    const inside = path.join(f.dataDir, "worktrees", "wt");
    fs.mkdirSync(inside, { recursive: true });
    const makeTask = (worktreePath: string) => {
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", profile: "quick_fix" });
      f.repo.setTaskWorktree(task.id, worktreePath, "b");
      return task.id;
    };
    const good = makeTask(inside);
    const escaped = makeTask(path.join(f.dataDir, "worktrees", "..", ".."));
    const orchestrator = new RunOrchestrator({
      repo: f.repo,
      worktreeManager: f.worktreeManager,
      dataDir: f.dataDir
    });
    const ptyManager = new PtyTerminalManager();
    const { app, injectWebSocket } = createDaemonApp({ ...f, orchestrator, ptyManager });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    injectWebSocket(server);
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const open = (taskId: string) =>
      new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?taskId=${taskId}&token=${f.token}`);

    try {
      const rejected = open(escaped);
      const [code] = (await once(rejected, "close")) as [number];
      expect(code).toBe(1008);

      const socket = open(good);
      let out = "";
      socket.on("message", (data) => {
        out += String(data);
      });
      await once(socket, "open");
      socket.send(JSON.stringify({ type: "resize", cols: 120, rows: 30 }));
      const data = process.platform === "win32" ? "echo ('ACP_' + 'WS_OK')\r" : "printf '%s%s\\n' ACP_ WS_OK\n";
      socket.send(JSON.stringify({ type: "input", data }));
      const deadline = Date.now() + 40_000;
      while (!out.includes("ACP_WS_OK") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(out).toContain("ACP_WS_OK");
      socket.close();
      await once(socket, "close");
    } finally {
      ptyManager.killAll();
      server.close();
      // Windows keeps the PTY cwd locked until the shell has exited.
      await new Promise((r) => setTimeout(r, 500));
      f.db.close();
    }
  });
});

function createLeadFixture(script: () => string) {
  const f = createFixture();
  const configPath = path.join(f.dataDir, "providers.yaml");
  fs.writeFileSync(
    configPath,
    "version: 1\nmemberships:\n  - { id: claude-a, adapter: claude-code, label: a, binary: fake, priority: 1 }\nerrorRules: {}\n",
    "utf8"
  );
  const providerPool = new ProviderPool(f.repo, new ProvidersConfigLoader(configPath));
  const adapter: AdapterContract = {
    id: "claude-code",
    binary: "fake",
    capabilities: {
      supportsJsonStream: true,
      supportsMidFlightSteering: false,
      supportsSessionResume: false,
      supportsMcpInjection: true,
      supportsEffortFlag: false,
      supportsApprovalHook: false
    },
    buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script()], cwd }),
    buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script()], cwd }),
    parseLine: (line) => ({ type: "run.output", summary: line, data: {}, highSignal: true }),
    healthCheck: async () => ({ ok: true, version: "test", error: null }),
    classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text })
  };
  const leadChat = new LeadChatOrchestrator({
    repo: f.repo, providerPool, dataDir: f.dataDir, resolveAdapter: () => adapter
  });
  const checkProposals = new CheckProposalService({
    getWorkspace: (id) => f.repo.getWorkspace(id),
    isChatRunning: (id) => leadChat.isChatRunning(id),
    shareResult: (id, summary) => leadChat.queueCheckResult(id, summary),
    onBroadcast: (msg) => daemon.broadcast(msg)
  });
  const orchestrator = new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir });
  const daemon = createDaemonApp({
    ...f, orchestrator, providerPool, leadChat, checkProposals, mcpTokens: { worker: "w".repeat(48), lead: "l".repeat(48) }
  });
  leadChat.setOnBroadcast(daemon.broadcast);
  const send = async (method: string, url: string, body?: unknown) =>
    daemon.app.request(`http://127.0.0.1:4000${url}`, {
      method,
      headers: f.headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  return { ...f, ...daemon, adapter, leadChat, checkProposals, send };
}

describe("Task archive", () => {
  it("archives and restores finished tasks, rejects unfinished tasks and deletes archived chat tasks", async () => {
    const f = createLeadFixture(() => "");
    try {
      const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p", chatSessionId: chat.id });
      const archive = (archived: boolean) => f.send("POST", `/api/tasks/${task.id}/archive`, { archived });
      for (const status of ["running", "ready_to_merge"] as const) {
        f.repo.updateTaskStatus(task.id, status);
        const response = await archive(true);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: "Only a finished task can be archived." });
      }
      f.repo.updateTaskStatus(task.id, "done");
      expect((await f.send("POST", `/api/tasks/${task.id}/archive`, { archived: "yes" })).status).toBe(400);
      const response = await archive(true);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ task: { id: task.id, archivedAt: expect.any(String) } });
      expect(await (await archive(false)).json()).toMatchObject({ task: { id: task.id, archivedAt: null } });
      f.repo.updateTaskStatus(task.id, "failed");
      expect((await archive(true)).status).toBe(200);
      expect((await f.send("DELETE", `/api/chats/${chat.id}`)).status).toBe(200);
      expect(f.repo.getTask(task.id)).toBeNull();
    } finally {
      f.db.close();
    }
  });
});

describe("Daemon Phase 3A routes", () => {
  it("branches from a reply and rejects invalid or missing messages", async () => {
    const f = createLeadFixture(() => "");
    try {
      const source = f.repo.createChatSession({ workspaceId: f.workspace.id, title: "Chat" });
      const question = f.repo.createChatMessage({ chatSessionId: source.id, role: "user", content: "one" });
      const reply = f.repo.createChatMessage({ chatSessionId: source.id, role: "assistant", content: "two" });
      const url = `/api/chats/${source.id}/branch`;
      const response = await f.send("POST", url, { messageId: reply.id });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ session: { title: "Chat (branch)", branchedFromChatId: source.id } });
      expect((await f.send("POST", url, { messageId: "" })).status).toBe(400);
      expect((await f.send("POST", url, { messageId: reply.id, extra: true })).status).toBe(400);
      expect((await f.send("POST", url, { messageId: question.id })).status).toBe(400);
      expect((await f.send("POST", url, { messageId: "missing" })).status).toBe(404);
    } finally {
      f.db.close();
    }
  });

  it("reports chat usage and returns 404 for a missing chat", async () => {
    const f = createLeadFixture(() => "");
    try {
      const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
      const response = await f.send("GET", `/api/chats/${chat.id}/usage`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ lead: null, tasks: [] });

      const missing = await f.send("GET", "/api/chats/missing/usage");
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "Chat session not found" });
    } finally {
      f.db.close();
    }
  });

  it("lists, runs, dismisses and clears chat checks with scoped 404 and 409 responses", async () => {
    const f = createLeadFixture(() => "");
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const other = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const url = `/api/chats/${chat.id}/checks`;
    const input = { command: [process.execPath, "-e", "console.log('check output')"], reason: "Check the output" };
    const runnable = f.checkProposals.propose(chat.id, f.workspace.id, input);
    const dismissible = f.checkProposals.propose(chat.id, f.workspace.id, input);
    try {
      expect(await (await f.send("GET", url)).json()).toEqual({ checks: [runnable, dismissible] });
      expect((await f.send("GET", "/api/chats/missing/checks")).status).toBe(404);
      expect((await f.send("POST", `/api/chats/missing/checks/${runnable.id}/run`)).status).toBe(404);
      expect((await f.send("POST", `/api/chats/${other.id}/checks/${runnable.id}/run`)).status).toBe(404);
      expect((await f.send("POST", `${url}/missing/dismiss`)).status).toBe(404);
      f.repo.updateChatSession(chat.id, { status: "running" });
      expect((await f.send("POST", `${url}/${runnable.id}/run`)).status).toBe(409);
      f.repo.updateChatSession(chat.id, { status: "idle" });
      const run = await f.send("POST", `${url}/${runnable.id}/run`);
      expect(run.status).toBe(200);
      expect(await run.json()).toMatchObject({ check: { id: runnable.id, status: "completed", output: "check output\n" } });
      expect(f.repo.listChatMessages(chat.id)).toMatchObject([{ role: "system", content: expect.stringContaining("check output") }]);
      expect((await f.send("POST", `${url}/${runnable.id}/run`)).status).toBe(409);
      const dismiss = await f.send("POST", `${url}/${dismissible.id}/dismiss`);
      expect(dismiss.status).toBe(200);
      expect(await dismiss.json()).toMatchObject({ check: { id: dismissible.id, status: "dismissed" } });
      expect((await f.send("POST", `${url}/${dismissible.id}/dismiss`)).status).toBe(409);
      expect((await f.send("DELETE", `/api/chats/${chat.id}`)).status).toBe(200);
      expect(f.checkProposals.list(chat.id)).toEqual([]);
      expect((await f.send("GET", url)).status).toBe(404);
    } finally {
      f.db.close();
    }
  });

  it("requires a Bearer token on both MCP endpoints and isolates scoped MCP tokens", async () => {
    const f = createLeadFixture(() => "");
    for (const scope of ["worker", "lead"]) {
      const res = await f.app.request(`http://127.0.0.1:4000/mcp/${scope}?workspaceId=${f.workspace.id}`, {
        method: "POST",
        headers: { Host: "127.0.0.1:4000" }
      });
      expect(res.status).toBe(401);
    }

    const mcpTokens = { worker: "w".repeat(48), lead: "l".repeat(48) };
    const { app } = createDaemonApp({
      ...f,
      mcpTokens,
      orchestrator: new RunOrchestrator({ repo: f.repo, worktreeManager: f.worktreeManager, dataDir: f.dataDir })
    });
    const req = (url: string, bearer: string) =>
      app.request(`http://127.0.0.1:4000${url}`, {
        method: "POST",
        headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }
      });

    // Worker token cannot reach /mcp/lead or REST APIs (e.g. /api/inbox).
    const bound = scopeMcpToken(mcpTokens.worker, new URLSearchParams({ workspaceId: "ws_a" }));
    expect((await req(`/mcp/worker?workspaceId=ws_a`, bound)).status).toBe(400);
    expect((await req(`/mcp/worker?workspaceId=ws_b`, bound)).status).toBe(401);
    expect((await req(`/mcp/worker?workspaceId=ws_a`, mcpTokens.worker)).status).toBe(401);
    expect((await req(`/mcp/lead`, mcpTokens.worker)).status).toBe(401);
    expect((await req(`/api/inbox`, mcpTokens.worker)).status).toBe(401);
    // Lead token cannot reach /mcp/worker or REST APIs.
    const leadBound = scopeMcpToken(mcpTokens.lead, new URLSearchParams());
    expect((await req(`/mcp/lead`, leadBound)).status).toBe(400);
    expect((await req(`/mcp/worker`, mcpTokens.lead)).status).toBe(401);
    expect((await req(`/api/inbox`, mcpTokens.lead)).status).toBe(401);
    f.db.close();
  });

  it("binds the tool list to the scoped token", async () => {
    const token = scopeMcpToken("secret", new URLSearchParams("workspaceId=w&tools=memory_search"));
    expect(scopeMcpToken("secret", new URLSearchParams("workspaceId=w&tools=memory_search,memory_add"))).not.toBe(token);
    expect(scopeMcpToken("secret", new URLSearchParams("workspaceId=w"))).not.toBe(token);

    const app = new Hono();
    app.use("*", createSecurityMiddleware("t".repeat(48), { worker: "secret", lead: "other" }));
    app.all("/mcp/worker", (c) => c.body(null, 204));
    const status = async (query: string) =>
      (await app.request(`http://127.0.0.1:4000/mcp/worker?${query}`, {
        headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` }
      })).status;
    expect(await status("workspaceId=w&tools=memory_search")).toBe(204);
    expect(await status("workspaceId=w&tools=memory_search,memory_add")).toBe(401);
    expect(await status("workspaceId=w&tools=memory_add&tools=memory_search")).toBe(401);
    expect(await status("workspaceId=w")).toBe(401);
  });

  it("adds, searches and supersedes workspace memory with secrets scrubbed", async () => {
    const f = createLeadFixture(() => "");
    const base = `/api/workspaces/${f.workspace.id}/memory`;
    const secret = "sk-1234567890abcdef123456";
    const created = await f.send("POST", base, { kind: "rule", title: "Pinned zebra", content: `key ${secret}` });
    expect(created.status).toBe(201);
    const { item } = (await created.json()) as { item: { id: string; content: string } };
    expect(item.content).not.toContain(secret);

    const found = await f.send("GET", `${base}?q=zebra`);
    expect(((await found.json()) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual([item.id]);

    const url = `/api/memory/${item.id}/supersede`;
    expect((await f.send("POST", url, { title: "Pinned okapi", content: "new" })).status).toBe(200);
    expect((await f.send("POST", url, { title: "again", content: "new" })).status).toBe(409);
    const all = await f.send("GET", `${base}?includeSuperseded=true`);
    expect(((await all.json()) as { items: unknown[] }).items).toHaveLength(2);
    expect((await f.send("GET", "/api/workspaces/nope/memory")).status).toBe(404);
    f.db.close();
  });

  it("keeps, returns and removes a message that waits for the Lead", async () => {
    const f = createLeadFixture(() => `console.log("hi")`);
    try {
      const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
      const url = `/api/chats/${chat.id}/queued`;
      expect((await f.send("PUT", url, { content: "   " })).status).toBe(400);
      expect((await f.send("PUT", url, { content: "x".repeat(8001) })).status).toBe(400);
      expect((await f.send("PUT", "/api/chats/nope/queued", { content: "a" })).status).toBe(404);
      expect((await f.send("DELETE", "/api/chats/nope/queued")).status).toBe(404);
      expect((await f.send("POST", `${url}/send`)).status).toBe(404);

      f.repo.updateChatSession(chat.id, { status: "failed" });
      const stored = await f.send("PUT", url, { content: "later" });
      expect(await stored.json()).toMatchObject({ session: { queued: { content: "later" } } });
      const long = await f.send("POST", `/api/chats/${chat.id}/messages`, { content: "x".repeat(8000) });
      expect(long.status).toBe(400);
      expect(await long.json()).toEqual({ error: "The waiting message is full. Send it now, edit it or remove it." });
      expect(await (await f.send("DELETE", url)).json()).toMatchObject({ removed: { content: "later" } });
      expect(await (await f.send("DELETE", url)).json()).toMatchObject({ removed: null });
    } finally {
      await f.leadChat.stopAll();
      f.db.close();
    }
  });

  it("creates, reads and patches chats, and returns 409 for a concurrent message", async () => {
    let release = "";
    const f = createLeadFixture(
      () => `const fs=require("node:fs");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(t);console.log("hi")}},20);`
    );
    release = path.join(f.dataDir, "release");
    const created = await f.send("POST", `/api/workspaces/${f.workspace.id}/chats`, { title: "One" });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };
    const url = `/api/chats/${session.id}`;

    expect((await f.send("PATCH", url, { title: "Two", autoWake: true })).status).toBe(200);
    expect((await f.send("PATCH", url, { membershipId: "nope" })).status).toBe(400);
    expect((await f.send("PATCH", "/api/chats/nope", { title: "x" })).status).toBe(404);
    const detail = await f.send("GET", url);
    expect(await detail.json()).toMatchObject({ session: { title: "Two", autoWake: true }, messages: [], tasks: [] });

    const first = f.send("POST", `${url}/messages`, { content: "one" });
    await vi.waitFor(() => expect(f.repo.getChatSession(session.id)?.status).toBe("running"));
    expect((await f.send("POST", `${url}/messages`, { content: "two" })).status).toBe(409);
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "p" });
    expect((await f.send("POST", `${url}/summarize-task`, { taskId: task.id })).status).toBe(409);
    const query = new URLSearchParams({
      workspaceId: f.workspace.id, chatSessionId: session.id, runId: f.leadChat.attemptId(session.id)!
    });
    const token = scopeMcpToken("l".repeat(48), query);
    const request = f.app.request(`http://127.0.0.1:4000/mcp/lead?${query}`, {
      method: "POST",
      headers: { ...f.headers, Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    const listed = await Promise.resolve(request).finally(() => fs.writeFileSync(release, ""));
    expect((await first).status).toBe(200);
    expect(listed.status).toBe(200);
    const { result } = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools).toHaveLength(18);
    expect(result.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["read_task_activity", "read_task_output"]));
    expect((await f.send("POST", `${url}/stop`)).status).toBe(404);
    f.db.close();
  });

  it("round-trips the stdio MCP bridge to /mcp/lead", async () => {
    const f = createLeadFixture(() => "setInterval(() => {}, 50)");
    const session = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const server = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const turn = f.leadChat.sendMessage(session.id, "Keep the attempt open");
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await vi.waitFor(() => expect(f.leadChat.attemptId(session.id)).toBeDefined());
      const bridge = buildMcpBridge(
        { baseUrl: `http://127.0.0.1:${port}`, token: "l".repeat(48) }, "lead", f.workspace.id, session.id,
        undefined, f.leadChat.attemptId(session.id)
      );
      const running = child = spawn(bridge.command, bridge.args, { env: { ...process.env, ...bridge.env } });
      const lines = readline.createInterface({ input: running.stdout })[Symbol.asyncIterator]();
      const rpc = async (id: number, method: string, params: unknown) => {
        running.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        return JSON.parse((await lines.next()).value as string) as { id: number; result: Record<string, unknown> };
      };
      const init = await rpc(1, "initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" }
      });
      expect(init.result).toMatchObject({ serverInfo: { name: "acp-lead-mcp-server" } });
      const listed = await rpc(2, "tools/list", {});
      expect((listed.result.tools as unknown[]).length).toBe(18);
      await rpc(3, "tools/call", { name: "memory_add", arguments: { kind: "note", title: "via bridge", content: "c" } });
      expect(f.repo.listMemoryItems(f.workspace.id).map((i) => i.title)).toEqual(["via bridge"]);
      const rawList = (url: URL) => f.app.request(url, {
        method: "POST",
        headers: {
          ...f.headers, Authorization: `Bearer ${bridge.env.ACP_MCP_TOKEN}`, Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })
      });
      const endpoint = new URL(bridge.env.ACP_MCP_URL!);
      const forged = new URL(endpoint);
      forged.searchParams.set("runId", "different-attempt");
      expect((await rawList(forged)).status).toBe(401);
      const stopped = f.leadChat.stopSession(session.id);
      expect(f.leadChat.attemptId(session.id)).toBeUndefined();
      await stopped;
      expect((await rawList(endpoint)).status).toBe(401);
    } finally {
      child?.kill();
      await f.leadChat.stopSession(session.id);
      await turn;
      server.close();
      f.db.close();
    }
  }, 20000);

  it("injects worker MCP config, removes it after the run, and reports the settled task", async () => {
    const f = createLeadFixture(() => "");
    let configFile = "";
    let workerUrl = "";
    const settled: string[] = [];
    const orchestrator = new RunOrchestrator({
      repo: f.repo,
      worktreeManager: f.worktreeManager,
      dataDir: f.dataDir,
      resolveAdapter: () => ({
        ...f.adapter,
        buildCommand: (input) => {
          configFile = input.mcpConfigFile!;
          workerUrl = input.mcpBridge!.env.ACP_MCP_URL!;
          expect(fs.existsSync(configFile)).toBe(true);
          return { command: process.execPath, args: ["-e", ""], cwd: input.cwd };
        }
      }),
      getMcpEndpoint: () => ({ baseUrl: "http://127.0.0.1:1", token: f.token }),
      onTaskSettled: (task) => settled.push(`${task.chatSessionId}:${task.status}`)
    });
    const session = f.repo.createChatSession({ workspaceId: f.workspace.id });
    await orchestrator.startTask(f.workspace, "p", { chatSessionId: session.id });
    await vi.waitFor(() => expect(settled).toEqual([`${session.id}:done`]), { timeout: 40_000 });
    expect(workerUrl).toContain("/mcp/worker?");
    expect(fs.existsSync(configFile)).toBe(false);
    f.db.close();
  }, 20000);

  it("appends the profile's skills and scopes the worker tool list from skillsFile", async () => {
    const f = createLeadFixture(() => "");
    const skillsFile = path.join(f.dataDir, "skills.yaml");
    fs.writeFileSync(skillsFile, [
      "version: 1",
      "skills:",
      "  - { id: s, profiles: [cross_review], keywords: [], instructions: Check the auth paths. }",
      "mcpTools:",
      "  cross_review: [memory_search]"
    ].join("\n"));
    let seen: { prompt: string; url: string } | undefined;
    const settled: string[] = [];
    const orchestrator = new RunOrchestrator({
      repo: f.repo,
      worktreeManager: f.worktreeManager,
      dataDir: f.dataDir,
      skillsFile,
      resolveAdapter: () => ({
        ...f.adapter,
        buildCommand: (input) => {
          seen = { prompt: input.prompt, url: input.mcpBridge!.env.ACP_MCP_URL! };
          return { command: process.execPath, args: ["-e", ""], cwd: input.cwd };
        }
      }),
      getMcpEndpoint: () => ({ baseUrl: "http://127.0.0.1:1", token: f.token }),
      onTaskSettled: (task) => settled.push(task.status)
    });
    await orchestrator.startTask(f.workspace, "p", { profile: "cross_review" });
    await vi.waitFor(() => expect(settled).toEqual(["done"]), { timeout: 40_000 });
    expect(seen!.prompt).toContain("\n\n# Skills\nCheck the auth paths.");
    expect(new URL(seen!.url).searchParams.get("tools")).toBe("memory_search");
    f.db.close();
  }, 20000);
});
