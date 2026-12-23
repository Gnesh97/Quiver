import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocket } from "ws";
import type { AdapterContract } from "@acp/shared";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { PtyTerminalManager } from "../terminal/pty-manager.js";
import { broadcastWithBackpressure, createDaemonApp, MAX_WS_BUFFERED_BYTES } from "./app.js";
import { createSecurityMiddleware } from "./auth-middleware.js";

const tmpDirs: string[] = [];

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

  it("rejects missing token (401) and evil Host/Origin (403), and executes + logs a task", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-data-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const worktrees = new WorktreeManager();
    const token = "c".repeat(64);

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
      buildCommand: ({ cwd }) => ({
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync('a.txt', 'changed\\n'); console.log('ok-line');`],
        cwd
      }),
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

    const taskRes = await app.request("http://127.0.0.1:4000/api/tasks", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ workspaceId: ws.id, prompt: "change a.txt" })
    });
    expect(taskRes.status).toBe(201);
    const created = (await taskRes.json()) as { task: { id: string }; run: { id: string } };

    // Wait for mock adapter completion
    const deadline = Date.now() + 5000;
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
      const deadline = Date.now() + 10000;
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
  }, 20000);
});
