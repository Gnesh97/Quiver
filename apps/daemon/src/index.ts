import crypto from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { WorktreeManager } from "@acp/core";
import { openDatabase } from "./db/connection.js";
import { runMigrations } from "./db/migrate.js";
import { DaemonRepository } from "./db/repository.js";
import { reconcileOnStartup } from "./orchestrator/reconcile.js";
import { RunOrchestrator } from "./orchestrator/run-orchestrator.js";
import { acquireDaemonLock, cleanupDaemonFiles, writeRuntimeInfo } from "./runtime/lock.js";
import { createDaemonApp } from "./server/app.js";

export interface StartDaemonOptions {
  dataDir?: string;
  port?: number;
}

export async function startDaemon(options: StartDaemonOptions = {}): Promise<{
  server: ReturnType<typeof serve>;
  port: number;
  token: string;
  dataDir: string;
  db: Database.Database;
}> {
  const defaultDataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..", "data");
  const dataDir = path.resolve(options.dataDir ?? process.env.ACP_DATA_DIR ?? defaultDataDir);
  acquireDaemonLock(dataDir);

  let db: Database.Database | undefined;
  let server: ReturnType<typeof serve> | undefined;
  try {
    db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const worktreeManager = new WorktreeManager();
    await reconcileOnStartup(repo, worktreeManager);

    const token = crypto.randomBytes(32).toString("hex");
    const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir });
    const { app, injectWebSocket } = createDaemonApp({ repo, orchestrator, worktreeManager, token });

    server = serve({
      fetch: app.fetch,
      hostname: "127.0.0.1",
      port: options.port ?? 0
    });
    injectWebSocket(server);

    await once(server, "listening");
    const address = server.address() as AddressInfo;
    writeRuntimeInfo(dataDir, {
      port: address.port,
      token,
      pid: process.pid,
      startedAt: new Date().toISOString()
    });

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void orchestrator
        .stopAll()
        .catch(() => {})
        .finally(() => {
          server?.close();
          db?.close();
          cleanupDaemonFiles(dataDir);
          process.exit(0);
        });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    return { server, port: address.port, token, dataDir, db };
  } catch (err) {
    server?.close();
    db?.close();
    cleanupDaemonFiles(dataDir);
    throw err;
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  startDaemon().catch((err) => {
    console.error("[acp-daemon] fatal startup error:", err);
    process.exit(1);
  });
}
