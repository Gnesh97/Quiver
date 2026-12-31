import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { ProvidersConfigLoader } from "@acp/core";
import type { ModelCatalog, QuotaNoticeView, WsServerMessage } from "@acp/shared";
import { readApiToken, startDaemon } from "./index.js";
import { openDatabase } from "./db/connection.js";
import { runMigrations } from "./db/migrate.js";
import { DaemonRepository } from "./db/repository.js";
import { DagScheduler } from "./orchestrator/dag-scheduler.js";
import { ProviderPool } from "./orchestrator/provider-pool.js";
import { RunOrchestrator } from "./orchestrator/run-orchestrator.js";
import { resolveDefaultsDir } from "./paths.js";
import { saveAttachment } from "./storage/attachments.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("readApiToken", () => {
  it("takes the token from stdin and refuses to start without one", async () => {
    const token = "a1".repeat(32);
    expect(await readApiToken(Readable.from([token.slice(0, 10), `${token.slice(10)}\n`]))).toBe(token);
    await expect(readApiToken(Readable.from(["short"]))).rejects.toThrow(/stdin/);
    await expect(readApiToken(Readable.from([]))).rejects.toThrow(/stdin/);
    await expect(readApiToken(Object.assign(Readable.from([token]), { isTTY: true }))).rejects.toThrow(/stdin/);
  });
});

describe("startDaemon", () => {
  it("keeps old attachments referenced by unfinished tasks and existing chats on startup", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-attachment-prune-"));
    vi.stubEnv("ACP_CONFIG_DIR", path.join(dataDir, "config"));
    vi.spyOn(ProviderPool.prototype, "runHealthChecks").mockResolvedValue([]);
    vi.spyOn(DagScheduler.prototype, "tickAll").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const token = "f".repeat(64);
    let port: number | undefined;
    try {
      const db = openDatabase(path.join(dataDir, "acp.sqlite"));
      let uploads: { ref: string; file: string }[];
      try {
        runMigrations(db);
        const repo = new DaemonRepository(db);
        const ws = repo.createWorkspace({ name: "demo", rootPath: dataDir });
        const old = new Date(Date.now() - 31 * 86400000);
        uploads = ["queued.pdf", "waiting.md", "steering.txt", "chat.txt", "done.log", "unused.txt"].map((name) => {
          const { ref } = saveAttachment(dataDir, ws.id, name, Uint8Array.of(1));
          const file = path.join(dataDir, "attachments", ws.id, ref.slice("@attachment:".length));
          fs.utimesSync(path.dirname(file), old, old);
          return { ref, file };
        });
        const [queued, waiting, steering, chat, done] = uploads;
        repo.createTask({ workspaceId: ws.id, prompt: queued!.ref, queuedStart: { provider: "claude-code" } });
        const pending = repo.createTask({ workspaceId: ws.id, prompt: waiting!.ref });
        repo.updateTaskStatus(pending.id, "needs_approval");
        repo.models.setContinuation(pending.id, {
          pauseId: "pause", runId: null, checkpointId: null, commentId: null,
          instructions: [`Read ${steering!.ref}\nThen continue.`]
        });
        const session = repo.createChatSession({ workspaceId: ws.id });
        repo.createChatMessage({ chatSessionId: session.id, role: "user", content: `See (${chat!.ref}).` });
        const finished = repo.createTask({ workspaceId: ws.id, prompt: done!.ref });
        repo.updateTaskStatus(finished.id, "done");
      } finally {
        db.close();
      }

      port = (await startDaemon({ dataDir, port: 0, token })).port;
      expect(uploads.map(({ file }) => fs.existsSync(file))).toEqual([true, true, true, true, false, false]);
    } finally {
      if (port !== undefined) {
        await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
          method: "POST", headers: { authorization: `Bearer ${token}` }
        });
        await vi.waitFor(() => expect(exit).toHaveBeenCalled());
      }
      signals.forEach((signal, i) => {
        for (const listener of process.listeners(signal)) {
          if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
        }
      });
      vi.unstubAllEnvs();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("restores quota warnings at startup and broadcasts quota changes over the authenticated socket", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-quota-api-"));
    const configDir = path.join(dataDir, "config");
    vi.stubEnv("ACP_CONFIG_DIR", configDir);
    vi.spyOn(ProviderPool.prototype, "runHealthChecks").mockResolvedValue([]);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const providersFile = path.join(resolveDefaultsDir(process.env), "providers.yaml");
    const pool = new ProviderPool(new DaemonRepository(db), new ProvidersConfigLoader(providersFile));
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    pool.observeQuota("claude-primary", [{ window: "weekly", resetsAt: endsAt, observedAt: new Date().toISOString(),
      usedRatio: 0.3, status: "warning" }]);
    db.close();

    const token = "f".repeat(64);
    const { port } = await startDaemon({ dataDir, port: 0, token });
    const base = `127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${token}` };
    const socket = new WebSocket(`ws://${base}/ws?token=${token}`);
    const received: WsServerMessage[] = [];
    socket.on("message", (message) => received.push(JSON.parse(message.toString()) as WsServerMessage));
    const request = (url: string, method = "GET") => fetch(`http://${base}/api/${url}`, { method, headers });
    const getNotices = async () => {
      const response = await request("quota-notices");
      expect(response.status).toBe(200);
      return (await response.json() as { notices: QuotaNoticeView[] }).notices;
    };

    try {
      await once(socket, "open");
      expect((await fetch(`http://${base}/api/quota-notices`)).status).toBe(401);
      const [notice] = await getNotices();
      expect(notice).toMatchObject({ accountId: "claude-primary", window: "weekly", endsAt, status: "warning" });
      const dismissPath = `quota-notices/${notice!.id}/dismiss`;
      const response = await request(dismissPath, "POST");
      expect(response.status).toBe(200);
      const dismissed = { ...notice!, status: "dismissed", revision: notice!.revision + 1 };
      expect(await response.json()).toEqual({ notice: dismissed });
      await vi.waitFor(() => expect(received).toContainEqual({ kind: "quota.notice.updated", ...dismissed }));
      expect(await getNotices()).toEqual([dismissed]);

      expect((await request("providers/claude-primary/reset-cooldown", "POST")).status).toBe(200);
      await vi.waitFor(() => expect(received).toContainEqual({ kind: "quota.notice.updated", ...dismissed,
        status: "cleared", revision: dismissed.revision + 1 }));
      expect(await getNotices()).toEqual([]);
      expect((await request(dismissPath, "POST")).status).toBe(404);
    } finally {
      socket.terminate();
      await request("shutdown", "POST");
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
      signals.forEach((signal, i) => {
        for (const listener of process.listeners(signal)) {
          if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
        }
      });
      vi.unstubAllEnvs();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("serves configured model efforts and announces a routing reload", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-catalog-"));
    const configDir = path.join(dataDir, "config");
    fs.mkdirSync(configDir);
    const routingPath = path.join(configDir, "routing.yaml");
    const routing = fs.readFileSync(path.join(resolveDefaultsDir(process.env), "routing.yaml"), "utf8");
    const withEffort = (effort: string) => `${routing}\nmodelEfforts:\n  claude-code:\n    claude-haiku-5-5: [${effort}]\n`;
    fs.writeFileSync(routingPath, withEffort("low"));
    vi.stubEnv("ACP_CONFIG_DIR", configDir);
    vi.spyOn(ProviderPool.prototype, "runHealthChecks").mockResolvedValue([]);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const token = "f".repeat(64);
    const address = await startDaemon({ dataDir, port: 0, token });
    const base = `127.0.0.1:${address.port}`;
    const headers = { authorization: `Bearer ${token}` };
    const socket = new WebSocket(`ws://${base}/ws?token=${token}`);
    const received: WsServerMessage[] = [];
    socket.on("message", (message) => received.push(JSON.parse(message.toString()) as WsServerMessage));
    const readEfforts = async () => {
      const response = await fetch(`http://${base}/api/model-catalog`, { headers });
      expect(response.status).toBe(200);
      const catalog = await response.json() as ModelCatalog;
      return catalog.find((entry) => entry.accountId === "claude-primary")?.models.find((model) => model.model === "claude-haiku-5-5")?.efforts;
    };

    try {
      await once(socket, "open");
      expect(await readEfforts()).toEqual(["low"]);

      fs.writeFileSync(`${routingPath}.tmp`, withEffort("high"));
      fs.renameSync(`${routingPath}.tmp`, routingPath);
      // macOS can report the first write late, which announces a reload of the old file before the new one is read.
      await vi.waitFor(async () => {
        expect(received.some((message) => message.kind === "providers.synced")).toBe(true);
        expect(await readEfforts()).toEqual(["high"]);
      }, { timeout: 20_000 });
    } finally {
      socket.terminate();
      await fetch(`http://${base}/api/shutdown`, { method: "POST", headers });
      await vi.waitFor(() => expect(exit).toHaveBeenCalled());
      signals.forEach((signal, i) => {
        for (const listener of process.listeners(signal)) {
          if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
        }
      });
      vi.unstubAllEnvs();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("wakes queued DAG tasks when something changes and every 30s until shutdown", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-daemon-"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const tickAll = vi.spyOn(DagScheduler.prototype, "tickAll");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));

    // Never settles: startup must not wait for it, and the real CLIs must not run in a test.
    const healthChecks = vi.spyOn(ProviderPool.prototype, "runHealthChecks").mockReturnValue(new Promise(() => {}));

    // A replaced skill that a daemon that was killed had moved aside.
    fs.mkdirSync(path.join(dataDir, "skills", ".replaced-0123abcd.mine.mine"), { recursive: true });

    const token = "d".repeat(64);
    const { port, db } = await startDaemon({ dataDir, port: 0, token });
    const health = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${token}` } });
    expect(health.status).toBe(200);
    expect(fs.readdirSync(path.join(dataDir, "skills"))).toEqual(["mine"]);
    expect(healthChecks).toHaveBeenCalledTimes(1);
    // Workers run below this directory and could read the token from any file in it.
    for (const entry of fs.readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(token), entry.name).toBe(false);
    }
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8"))).toMatchObject({ port, pid: process.pid });

    // A freed provider and a settled task can both make a waiting DAG task startable.
    const post = (url: string) => fetch(`http://127.0.0.1:${port}${url}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    const tick = vi.spyOn(DagScheduler.prototype, "tick").mockResolvedValue();
    const repo = new DaemonRepository(db);
    const workspace = repo.createWorkspace({ name: "w", rootPath: dataDir });
    const task = repo.createTask({ workspaceId: workspace.id, prompt: "p", specArtifactId: "art_x" });
    const beforeReset = tickAll.mock.calls.length;
    expect((await post("/api/providers/codex-primary/reset-cooldown")).status).toBe(200);
    expect(tickAll.mock.calls.length).toBe(beforeReset + 1);
    tick.mockClear();
    expect((await post(`/api/tasks/${task.id}/stop`)).status).toBe(200);
    expect(tick.mock.calls).toEqual([[workspace.id]]);

    const startup = tickAll.mock.calls.length;
    vi.advanceTimersByTime(30_000);
    expect(tickAll.mock.calls.length).toBe(startup + 1);

    // The same shutdown as for a signal, which would also reach the test runner's handlers.
    expect((await post("/api/shutdown")).status).toBe(200);
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    vi.advanceTimersByTime(60_000);
    expect(tickAll.mock.calls.length).toBe(startup + 1);

    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
      }
    });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);

  it("shuts down when asked while the startup cleanup still runs, and then starts no work", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-daemon-"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const tickAll = vi.spyOn(DagScheduler.prototype, "tickAll");
    const healthChecks = vi.spyOn(ProviderPool.prototype, "runHealthChecks").mockReturnValue(new Promise(() => {}));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    let finishCleanup!: () => void;
    const cleanup = vi.spyOn(RunOrchestrator.prototype, "retryPendingRemovals")
      .mockReturnValue(new Promise<void>((resolve) => { finishCleanup = resolve; }));

    const token = "e".repeat(64);
    const started = startDaemon({ dataDir, port: 0, token });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled(), { timeout: 20_000 });
    const { port } = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8")) as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    finishCleanup();
    await started;
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    vi.advanceTimersByTime(60_000);
    expect(tickAll).not.toHaveBeenCalled();
    expect(healthChecks).not.toHaveBeenCalled();

    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
      }
    });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);
});
