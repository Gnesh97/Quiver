import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import type { AccountLoginStartResponse } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "../server/app.js";
import { AccountLogins } from "./account-logins.js";

const token = "c".repeat(64);
const loginPath = "/api/accounts/logins";
const signIn = { adapter: "codex-cli", label: "New account" };
const headers = {
  Host: "127.0.0.1:4000",
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json"
};

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-logins-http-"));
  const db = openDatabase(":memory:");
  let accountLogins: AccountLogins | undefined;
  onTestFinished(async () => {
    await accountLogins?.stopAll();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const worktreeManager = new WorktreeManager();
  const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir });
  const filePath = path.join(dataDir, "providers.yaml");
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1,
    memberships: [{
      id: "codex-existing", adapter: "codex-cli", label: "Existing account", binary: process.execPath,
      priority: 1, concurrencyLimit: 1, windowLimit: 1, windowDurationSec: 60, enabled: true
    }],
    errorRules: { rate_limit: [], auth: [], transient: [] }
  }));
  const configLoader = new ProvidersConfigLoader(filePath);
  const providerPool = new ProviderPool(repo, configLoader);
  const events = new EventEmitter<{ data: [string]; exit: [{ exitCode: number }] }>();
  const term = {
    pid: 0,
    onData: (listener: (data: string) => void) =>
      events.on("data", listener),
    onExit: (listener: (event: { exitCode: number }) => void) =>
      events.on("exit", listener),
    write: vi.fn(),
    resize: vi.fn(),
    kill: () => { events.emit("exit", { exitCode: 1 }); }
  };
  const spawnPty = vi.fn(() => term);
  const execCli = vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "" }));
  accountLogins = new AccountLogins({ dataDir, configLoader, providerPool, spawnPty, execCli });
  const onShutdown = vi.fn();
  const { app, injectWebSocket } = createDaemonApp({
    repo, orchestrator, worktreeManager, dataDir, token, accountLogins, onShutdown
  });
  const request = (url: string, method: string, body?: string) =>
    app.request(`http://127.0.0.1:4000${url}`, { method, body, headers });
  const start = () => request(loginPath, "POST", JSON.stringify(signIn));
  return { app, injectWebSocket, accountLogins, request, start, spawnPty, term, events, onShutdown };
}

describe("Account sign-in HTTP and WebSocket routes", () => {
  it("requires authentication for the HTTP request and the WebSocket upgrade", async () => {
    const { app } = setup();
    expect((await app.request(`http://127.0.0.1:4000${loginPath}?token=${token}`, {
      method: "POST",
      headers: { Host: headers.Host, "Content-Type": "application/json" },
      body: JSON.stringify(signIn)
    })).status).toBe(401);
    expect((await app.request("http://127.0.0.1:4000/ws/account-login", {
      headers: { Host: headers.Host, Upgrade: "websocket" }
    })).status).toBe(401);
  });

  it("validates sign-in input and allows just one active sign-in", async () => {
    const { request, start } = setup();
    expect((await request(loginPath, "POST", "{")).status).toBe(400);
    expect((await request(loginPath, "POST", JSON.stringify({ ...signIn, label: " " }))).status).toBe(400);
    const responses = await Promise.all([start(), start()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const created = responses.find((response) => response.status === 201)!;
    expect(await created.json()).toMatchObject({
      ...signIn,
      loginId: expect.any(String),
      accountId: expect.any(String)
    });
  });

  it("blocks shutdown during sign-in and allows it after cancellation", async () => {
    const { request, start, onShutdown } = setup();
    const { loginId } = (await (await start()).json()) as AccountLoginStartResponse;
    expect((await request("/api/shutdown", "POST")).status).toBe(409);
    expect(onShutdown).not.toHaveBeenCalled();

    const url = `${loginPath}/${loginId}`;
    const cancelled = await request(url, "DELETE");
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ ok: true });
    const missing = await request(url, "DELETE");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Sign-in not found" });

    expect((await request("/api/shutdown", "POST")).status).toBe(200);
    expect(onShutdown).toHaveBeenCalledOnce();
  });

  it("rejects unknown and duplicate WebSockets and forwards terminal traffic on the attached socket", async () => {
    const { app, injectWebSocket, accountLogins, start, spawnPty, term, events } = setup();
    const { loginId } = (await (await start()).json()) as AccountLoginStartResponse;
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    const sockets: WebSocket[] = [];
    try {
      injectWebSocket(server);
      await once(server, "listening", { signal: AbortSignal.timeout(5_000) });
      const { port } = server.address() as AddressInfo;
      const open = (id: string) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/account-login?loginId=${id}&token=${token}`);
        sockets.push(socket);
        return socket;
      };

      const [unknownCode] = await once(open("missing"), "close", { signal: AbortSignal.timeout(5_000) });
      expect(unknownCode).toBe(1008);
      expect(spawnPty).not.toHaveBeenCalled();

      const socket = open(loginId);
      await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
      const [duplicateCode] = await once(open(loginId), "close", { signal: AbortSignal.timeout(5_000) });
      expect(duplicateCode).toBe(1008);
      expect(spawnPty).toHaveBeenCalledOnce();

      const output = once(socket, "message", { signal: AbortSignal.timeout(5_000) });
      events.emit("data", "Continue in browser");
      const [data] = await output;
      expect(JSON.parse(String(data))).toEqual({ type: "output", data: "Continue in browser" });

      socket.send(JSON.stringify({ type: "input", data: "\r" }));
      socket.send(JSON.stringify({ type: "resize", cols: 0, rows: 30 }));
      socket.send(JSON.stringify({ type: "resize", cols: 120, rows: 30 }));
      await vi.waitFor(() => {
        expect(term.write).toHaveBeenCalledWith("\r");
        expect(term.resize).toHaveBeenCalledExactlyOnceWith(120, 30);
      });

      const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
      socket.close();
      await closed;
      await vi.waitFor(() => expect(accountLogins.isActive).toBe(false));
    } finally {
      for (const socket of sockets) {
        socket.on("error", () => {});
        socket.terminate();
      }
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });
});
