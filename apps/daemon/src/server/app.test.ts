import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { AdapterContract } from "@acp/shared";
import { WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "./app.js";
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
      parseLine: (line, stream) => ({ type: "run.output", summary: line, data: { stream }, highSignal: false })
    };

    const orchestrator = new RunOrchestrator({
      repo,
      worktreeManager: worktrees,
      dataDir,
      resolveAdapter: () => fakeAdapter
    });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager: worktrees, token });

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
    const logs = (await logsRes.json()) as { entries: Array<{ line: string }> };
    expect(logs.entries.some((e) => e.line.includes("ok-line"))).toBe(true);
    db.close();
  });
});
