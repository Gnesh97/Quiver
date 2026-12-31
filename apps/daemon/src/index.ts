import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { pruneAttachments } from "./storage/attachments.js";
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { ProvidersConfigLoader, RoutingConfigLoader, WorktreeManager } from "@acp/core";
import { AccountLogins } from "./accounts/account-logins.js";
import { LeadChatOrchestrator } from "./chat/lead-chat-orchestrator.js";
import { CheckpointStore } from "./db/checkpoint-store.js";
import { openDatabase } from "./db/connection.js";
import { runMigrations } from "./db/migrate.js";
import { DaemonRepository } from "./db/repository.js";
import { VaultStore } from "./db/vault-store.js";
import { CheckProposalService } from "./mcp/check-proposals.js";
import { Checkpoints } from "./orchestrator/checkpoints.js";
import { GithubFlow } from "./orchestrator/github-flow.js";
import { DagScheduler } from "./orchestrator/dag-scheduler.js";
import { MergeQueue } from "./orchestrator/merge-queue.js";
import { ProviderPool } from "./orchestrator/provider-pool.js";
import { reconcileOnStartup } from "./orchestrator/reconcile.js";
import { RebaseWatcher } from "./orchestrator/rebase-watcher.js";
import { Playbooks } from "./orchestrator/playbooks.js";
import { RunOrchestrator } from "./orchestrator/run-orchestrator.js";
import { VerificationGate } from "./orchestrator/verification-gate.js";
import { resolveConfigDir, resolveDefaultsDir, seedConfig } from "./paths.js";
import { NoticeService } from "./quota/notice-service.js";
import { acquireDaemonLock, cleanupDaemonFiles, writeRuntimeInfo } from "./runtime/lock.js";
import { createDaemonApp } from "./server/app.js";
import { SkillService } from "./skills/skill-service.js";
import { SpecEngine } from "./spec/spec-engine.js";
import { PtyTerminalManager } from "./terminal/pty-manager.js";
import { VaultSyncService } from "./vault/vault-sync-service.js";

export interface StartDaemonOptions {
  dataDir?: string;
  port?: number;
  /** The API token. It gives full control, so it must never be written to disk or passed on to a child process. */
  token?: string;
}

/** Stdin, because arguments and the environment are visible to other processes and inherited by the CLIs. */
export async function readApiToken(stdin: AsyncIterable<unknown> & { isTTY?: boolean }): Promise<string> {
  let input = "";
  if (!stdin.isTTY) for await (const chunk of stdin) input += String(chunk);
  const token = input.trim();
  if (!/^[0-9a-f]{64}$/.test(token)) {
    throw new Error("The daemon reads its API token (64 hex characters) from stdin. The desktop app starts it that way.");
  }
  return token;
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
  let configLoader: ProvidersConfigLoader | undefined;
  let routingConfigLoader: RoutingConfigLoader | undefined;
  let noticeService: NoticeService | undefined;
  try {
    db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const worktreeManager = new WorktreeManager();
    await reconcileOnStartup(repo, worktreeManager, dataDir);
    pruneAttachments(dataDir, Date.now(), repo.attachmentReferenceTexts());

    const token = options.token ?? crypto.randomBytes(32).toString("hex");
    const mcpTokens = {
      worker: crypto.randomBytes(32).toString("hex"),
      lead: crypto.randomBytes(32).toString("hex")
    };
    const defaultsDir = resolveDefaultsDir(process.env);
    const configDir = resolveConfigDir(process.env, defaultsDir);
    seedConfig(configDir, defaultsDir);
    const loader = new ProvidersConfigLoader(path.join(configDir, "providers.yaml"));
    configLoader = loader;
    const providerPool = new ProviderPool(repo, loader);
    const ptyManager = new PtyTerminalManager();
    const routingLoader = new RoutingConfigLoader(path.join(configDir, "routing.yaml"));
    routingConfigLoader = routingLoader;
    providerPool.setModelEfforts(routingLoader.getConfig().modelEfforts ?? {});
    const verificationGate = new VerificationGate({ providerPool });
    let mcpBaseUrl: string | null = null;
    const skills = new SkillService({ repo, providerPool, dataDir, builtinDir: path.join(defaultsDir, "skills"), home: os.homedir() });
    await skills.restoreReplaced();
    const vaultStore = new VaultStore(db);
    const vaultSync = new VaultSyncService({ repo, vaultStore, providerPool, dataDir, configDir, onBroadcast: (msg) => broadcast(msg) });
    await vaultSync.reconcileInterruptedSyncs();
    const leadChat = new LeadChatOrchestrator({
      skills,
      repo,
      providerPool,
      dataDir,
      configDir,
      getVaultConfig: () => vaultSync.getConfig(),
      routingConfigLoader: routingLoader,
      getMcpEndpoint: () => (mcpBaseUrl ? { baseUrl: mcpBaseUrl, token: mcpTokens.lead } : null)
    });
    const checkProposals = new CheckProposalService({
      getWorkspace: (id) => repo.getWorkspace(id),
      isChatRunning: (id) => leadChat.isChatRunning(id),
      shareResult: (id, summary) => leadChat.queueCheckResult(id, summary),
      onBroadcast: (msg) => broadcast(msg)
    });
    const checkpoints = new Checkpoints({ store: new CheckpointStore(db) });
    const playbooks = new Playbooks({ repo, store: repo.insights, onBroadcast: (msg) => broadcast(msg) });
    const orchestrator = new RunOrchestrator({
      skills,
      checkpoints,
      playbooks,
      getMcpEndpoint: () => (mcpBaseUrl ? { baseUrl: mcpBaseUrl, token: mcpTokens.worker } : null),
      onTaskSettled: (task) => {
        void scheduler.tick(task.workspaceId);
        leadChat.handleWorkerSettled(task);
        vaultSync.handleTaskSettled(task);
      },
      repo,
      worktreeManager,
      dataDir,
      configDir,
      providerPool,
      routingConfigLoader: routingLoader,
      verificationGate,
      skillsFile: path.join(configDir, "skills.yaml"),
      closeTerminals: (taskId) => ptyManager.killByTask(taskId)
    });
    const scheduler = new DagScheduler({ repo, orchestrator, worktreeManager, onBroadcast: (msg) => broadcast(msg) });
    const mergeQueue = new MergeQueue({ repo, orchestrator, worktreeManager, dataDir, playbooks });
    const rebaseWatcher = new RebaseWatcher({ repo, orchestrator, worktreeManager, checkpoints, onBroadcast: (msg) => broadcast(msg) });
    const specEngine = new SpecEngine({
      repo, providerPool, dataDir, configDir, getVaultConfig: () => vaultSync.getConfig(), onBroadcast: (msg) => broadcast(msg)
    });
    const quotaNotices = new NoticeService(repo, providerPool, (msg) => broadcast(msg));
    noticeService = quotaNotices;
    const accountLogins = new AccountLogins({ dataDir, configLoader: loader, providerPool, onSynced: () => announceProviders() });
    await accountLogins.cleanupPendingProfiles();
    const { app, injectWebSocket, broadcast } = createDaemonApp({
      repo,
      orchestrator,
      worktreeManager,
      token,
      mcpTokens,
      dataDir,
      configDir,
      providerPool,
      accountLogins,
      quotaNotices,
      routingConfigLoader: routingLoader,
      ptyManager,
      leadChat,
      checkProposals,
      specEngine,
      vaultSync,
      scheduler,
      mergeQueue,
      checkpoints,
      rebaseWatcher,
      playbooks,
      skills,
      githubFlow: new GithubFlow({ repo, orchestrator, worktreeManager, dataDir, playbooks }),
      onShutdown: () => shutdown()
    });
    leadChat.setOnBroadcast(broadcast);
    providerPool.setOnUpdated((state) => {
      quotaNotices.refresh(state.membershipId);
      broadcast({ kind: "provider.updated", provider: state });
      scheduler.tickAll();
    });
    const announceProviders = () => {
      quotaNotices.refreshAll();
      broadcast({ kind: "providers.synced", providers: providerPool.listStates() });
      scheduler.tickAll();
    };
    providerPool.setOnCatalogChanged(announceProviders);
    loader.startWatching(() => {
      providerPool.syncConfig();
      announceProviders();
    });
    routingLoader.startWatching((config) => {
      providerPool.setModelEfforts(config.modelEfforts ?? {});
      announceProviders();
    });
    quotaNotices.refreshAll();

    server = serve({
      fetch: app.fetch,
      hostname: "127.0.0.1",
      port: options.port ?? 0
    });
    injectWebSocket(server);

    await once(server, "listening");
    const address = server.address() as AddressInfo;
    mcpBaseUrl = `http://127.0.0.1:${address.port}`;
    writeRuntimeInfo(dataDir, {
      port: address.port,
      pid: process.pid,
      startedAt: new Date().toISOString()
    });
    let shuttingDown = false;
    let wake: NodeJS.Timeout | undefined;
    let expiry: NodeJS.Timeout | undefined;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(wake);
      clearInterval(expiry);
      quotaNotices.close();
      loader.close();
      routingLoader.close();
      ptyManager.killAll();
      // scheduler and mergeQueue go first: they must block new work before the running work is stopped.
      void Promise.allSettled([
        scheduler.stop(), mergeQueue.stop(), leadChat.stopAll(), rebaseWatcher.stop(), orchestrator.stopAll(), specEngine.stop(),
        vaultSync.stop(), accountLogins.stopAll(), checkProposals.shutdown()
      ])
        .finally(() => {
          server?.close();
          // The response to /api/shutdown still has to leave. Waiting for the close would hang on open WebSockets.
          setTimeout(() => {
            db?.close();
            cleanupDaemonFiles(dataDir);
            process.exit(0);
          }, 200);
        });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    // Before any task starts: removing a worktree and adding one would race for .git/index.lock.
    await orchestrator.retryPendingRemovals();
    // A shutdown asked for during the cleanup: no work and no timer may start after it.
    if (!shuttingDown) {
      // Queued DAG tasks survive a restart; started only now that the MCP endpoint is known.
      scheduler.tickAll();
      // Finds out which CLIs are installed. Not awaited: probing them takes a while.
      void providerPool.runHealthChecks().catch((err: unknown) => console.error("[acp-daemon] CLI health check failed:", err));
      // A repo turning clean or a cooldown expiring emits no event.
      void rebaseWatcher.tick();
      wake = setInterval(() => {
        quotaNotices.refreshAll();
        scheduler.tickAll();
        void rebaseWatcher.tick();
      }, 30_000);
      wake.unref();
      void orchestrator.expireCheckpoints();
      // Restore points age in days, so once an hour is plenty.
      expiry = setInterval(() => void orchestrator.expireCheckpoints(), 60 * 60 * 1000);
      expiry.unref();
    }

    return { server, port: address.port, token, dataDir, db };
  } catch (err) {
    noticeService?.close();
    configLoader?.close();
    routingConfigLoader?.close();
    server?.close();
    db?.close();
    cleanupDaemonFiles(dataDir);
    throw err;
  }
}

// realpath: Node resolves links in import.meta.url but not in argv, and a mismatch would end the process without a word.
const isDirectRun = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  readApiToken(process.stdin).then((token) => startDaemon({ token })).catch((err) => {
    console.error("[acp-daemon] fatal startup error:", err);
    process.exit(1);
  });
}
