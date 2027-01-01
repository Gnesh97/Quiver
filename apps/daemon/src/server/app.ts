import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createNodeWebSocket } from "@hono/node-ws";
import {
  ContinueModelInputSchema,
  ArchiveTaskInputSchema,
  BranchChatInputSchema,
  DeleteInputSchema,
  CreateChatSessionInputSchema,
  CreateDiffCommentInputSchema,
  ApproveSpecInputSchema,
  CreateMemoryInputSchema,
  CreateSpecInputSchema,
  CreateTaskInputSchema,
  CreateWorkspaceInputSchema,
  FileRefDestinationSchema,
  IssuePreviewInputSchema,
  PullRequestPreviewInputSchema,
  ResolveGithubEntitiesInputSchema,
  ReviewCommentsInputSchema,
  FixChecksInputSchema,
  MemoryKindSchema,
  ResolveInboxInputSchema,
  SendChatMessageInputSchema,
  RewindInputSchema,
  RoutingSuggestionSchema,
  SavePlaybookInputSchema,
  SetupInputSchema,
  StartAccountLoginInputSchema,
  StartVaultSyncInputSchema,
  SteerTaskInputSchema,
  SupersedeMemoryInputSchema,
  UpdateAttachedFoldersInputSchema,
  UpdateChatSessionInputSchema,
  UpdateDiffCommentInputSchema,
  UpdateMainBranchInputSchema,
  UpdateSelectionInputSchema,
  UpdateVaultConfigInputSchema,
  UpdateWorkspaceVaultInputSchema,
  type AttachedFolder,
  type AttachedFolderInput,
  type InboxItemStatus,
  type WsServerMessage
} from "@acp/shared";
import {
  applyRoutingSuggestion,
  bootstrappedPaths,
  detectProjectSetup,
  effectiveDenyPaths,
  isForbiddenVaultRelPath,
  listRepoFiles,
  loadAcpConfig,
  matchDenyPath,
  rankPaths,
  repoFileRefs,
  scrubSecretsAndPii,
  suggestRouting,
  writeAcpYamlExclusive,
  validateAttachedFolders,
  validateDiffRelPath,
  type RoutingConfigLoader,
  type WorktreeManager
} from "@acp/core";
import type { AccountLogins } from "../accounts/account-logins.js";
import type { LeadChatOrchestrator } from "../chat/lead-chat-orchestrator.js";
import type { DaemonRepository } from "../db/repository.js";
import type { CheckProposalService } from "../mcp/check-proposals.js";
import { handleMcpHttpRequest } from "../mcp/mcp-server.js";
import { workerChoice } from "../orchestrator/model-choice.js";
import type { ProviderPool } from "../orchestrator/provider-pool.js";
import type { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import type { DagScheduler } from "../orchestrator/dag-scheduler.js";
import type { RebaseWatcher } from "../orchestrator/rebase-watcher.js";
import type { Checkpoints } from "../orchestrator/checkpoints.js";
import { SPEC_ISSUE_CHARS, type GithubFlow } from "../orchestrator/github-flow.js";
import { createTaskDiffSummaryService, taskDiffBase } from "../orchestrator/diff-summary.js";
import type { Playbooks } from "../orchestrator/playbooks.js";
import type { MergeQueue } from "../orchestrator/merge-queue.js";
import type { SpecEngine } from "../spec/spec-engine.js";
import type { NoticeService } from "../quota/notice-service.js";
import { readRunLogsWithOffsets } from "../storage/jsonl-logger.js";
import { MAX_ATTACHMENT_BYTES, saveAttachment } from "../storage/attachments.js";
import type { PtyTerminalManager } from "../terminal/pty-manager.js";
import type { VaultSyncService } from "../vault/vault-sync-service.js";
import { createSecurityMiddleware, type ScopedMcpTokens } from "./auth-middleware.js";
import { registerSkillRoutes } from "./skill-routes.js";
import { SkillInstaller } from "../skills/skill-install.js";
import type { SkillService } from "../skills/skill-service.js";

export const MAX_WS_BUFFERED_BYTES = 1024 * 1024;
const RESYNC_INTERVAL_MS = 1000;
const MAX_PTY_DIMENSION = 32_767; // Windows ConPTY uses signed 16-bit dimensions.
const { version } = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
const SyncConfigInputSchema = CreateWorkspaceInputSchema.pick({ allowBootstrapCommands: true }).optional();

export interface BroadcastSocket {
  send: (data: string) => void;
  raw?: unknown;
}

const resyncSentBySocket = new WeakMap<BroadcastSocket, Map<string, number>>();

export function broadcastWithBackpressure(
  sockets: Set<BroadcastSocket>,
  msg: WsServerMessage,
  maxBufferedBytes = MAX_WS_BUFFERED_BYTES
): void {
  const encoded = JSON.stringify(msg);
  for (const ws of sockets) {
    try {
      const buffered = (ws.raw as { bufferedAmount?: number } | undefined)?.bufferedAmount ?? 0;
      if (msg.kind !== "run.chunk" || buffered <= maxBufferedBytes) {
        ws.send(encoded);
        continue;
      }
      const sent = resyncSentBySocket.get(ws) ?? new Map<string, number>();
      resyncSentBySocket.set(ws, sent);
      const now = Date.now();
      if (now - (sent.get(msg.runId) ?? 0) < RESYNC_INTERVAL_MS) continue;
      sent.set(msg.runId, now);
      ws.send(JSON.stringify({ kind: "resync.required", taskId: msg.taskId, runId: msg.runId }));
    } catch {
      sockets.delete(ws);
    }
  }
}

/** Returns the real path of a task worktree only if it is a directory strictly inside dataDir/worktrees. */
function resolveWorktree(dataDir: string, worktreePath: string): string | null {
  try {
    const root = fs.realpathSync(path.resolve(dataDir, "worktrees")) + path.sep;
    const resolved = fs.realpathSync(path.resolve(worktreePath));
    return resolved.startsWith(root) && fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function parseTerminalMessage(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface DaemonAppDeps {
  repo: DaemonRepository;
  orchestrator: RunOrchestrator;
  worktreeManager: WorktreeManager;
  token: string;
  mcpTokens?: ScopedMcpTokens;
  dataDir: string;
  configDir?: string;
  providerPool?: ProviderPool;
  accountLogins?: AccountLogins;
  quotaNotices?: NoticeService;
  routingConfigLoader?: RoutingConfigLoader;
  ptyManager?: PtyTerminalManager;
  leadChat?: LeadChatOrchestrator;
  checkProposals?: CheckProposalService;
  specEngine?: SpecEngine;
  vaultSync?: VaultSyncService;
  scheduler?: DagScheduler;
  mergeQueue?: MergeQueue;
  checkpoints?: Checkpoints;
  rebaseWatcher?: RebaseWatcher;
  playbooks?: Playbooks;
  githubFlow?: GithubFlow;
  skills?: SkillService;
  /** Must stop everything that starts work by itself before it returns. */
  onShutdown?: () => void;
}

const scrub = (text: string) => scrubSecretsAndPii(text).text;

const CODE_STATUS = { BAD_REQUEST: 400, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409 } as const;

function codedError(c: Context, err: unknown, fallback: 400 | 409 | 500 = 500) {
  const code = (err as { code?: keyof typeof CODE_STATUS } | null)?.code;
  const message = err instanceof Error ? err.message : "Request failed";
  return c.json({ error: message }, (code && CODE_STATUS[code]) || fallback);
}

export function createDaemonApp(deps: DaemonAppDeps) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const sockets = new Set<BroadcastSocket>();

  const broadcast = (msg: WsServerMessage) => broadcastWithBackpressure(sockets, msg);

  deps.orchestrator.setBroadcaster(broadcast);
  app.use("*", createSecurityMiddleware(deps.token, deps.mcpTokens));

  // A request can be about to start work that no component knows of yet.
  let openWrites = 0;
  let shuttingDown = false;
  app.use("*", async (c, next) => {
    if (shuttingDown) return c.json({ error: "Daemon is shutting down" }, 503);
    if (c.req.method === "GET") return next();
    openWrites++;
    try {
      await next();
    } finally {
      openWrites--;
    }
  });

  app.post("/api/shutdown", (c) => {
    const isBusy = openWrites > 1 || deps.orchestrator.isActive || deps.leadChat?.isActive ||
      deps.specEngine?.isActive || deps.vaultSync?.isActive || deps.mergeQueue?.isActive || deps.ptyManager?.isActive || deps.accountLogins?.isActive;
    if (isBusy) return c.json({ error: "Tasks or terminals are still open" }, 409);
    shuttingDown = true;
    deps.onShutdown?.();
    return c.json({ ok: true });
  });

  app.get("/health", (c) =>
    c.json({ ok: true, pid: process.pid, version, uptimeMs: Math.round(process.uptime() * 1000) })
  );

  app.get("/api/workspaces", (c) => c.json({ workspaces: deps.repo.listWorkspaces() }));

  app.get("/api/workspaces/:id/files", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    try {
      const config = loadAcpConfig(workspace.rootPath);
      const paths = await listRepoFiles(workspace.rootPath, effectiveDenyPaths(config));
      return c.json({ files: rankPaths(paths, c.req.query("q") ?? "", 20) });
    } catch {
      return c.json({ error: "Failed to search workspace files" }, 500);
    }
  });

  app.post("/api/workspaces/:id/file-refs", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const body = await c.req.json().catch(() => undefined);
    const paths = body?.paths;
    if (!Array.isArray(paths) || !paths.every((file) =>
      typeof file === "string" && path.isAbsolute(file) && !file.includes("\0")
    )) {
      return c.json({ error: "Expected an array of absolute paths" }, 400);
    }
    const destination = FileRefDestinationSchema.safeParse(body?.destination);
    if (!destination.success) return c.json({ error: "Expected chat or worker as the attachment destination" }, 400);
    try {
      const config = loadAcpConfig(workspace.rootPath);
      return c.json(await repoFileRefs(workspace.rootPath, paths, effectiveDenyPaths(config), workspace.mainBranch, destination.data));
    } catch {
      return c.json({ error: "Failed to resolve workspace file references" }, 500);
    }
  });

  app.post("/api/workspaces/:id/attachments", bodyLimit({
    maxSize: MAX_ATTACHMENT_BYTES,
    onError: (c) => c.json({ error: "Attachment exceeds 10 MiB" }, 413)
  }), async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/octet-stream") {
      return c.json({ error: "Expected application/octet-stream" }, 415);
    }
    const name = c.req.query("name");
    if (!name) return c.json({ error: "Attachment name is required" }, 400);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) return c.json({ error: "Attachment exceeds 10 MiB" }, 413);
    try {
      return c.json(saveAttachment(deps.dataDir, workspace.id, name, bytes), 201);
    } catch (error) {
      if (error instanceof Error && error.message === "Unsupported attachment extension") {
        return c.json({ error: error.message }, 400);
      }
      return c.json({ error: "Failed to save attachment" }, 500);
    }
  });

  app.post("/api/workspaces", async (c) => {
    const parsed = CreateWorkspaceInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    let canonicalRoot: string;
    try {
      canonicalRoot = await deps.worktreeManager.validateRepo(parsed.data.rootPath);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid git repository" }, 400);
    }
    let acpConfig;
    try {
      acpConfig = loadAcpConfig(canonicalRoot);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid .acp.yaml" }, 400);
    }
    try {
      const mainBranch =
        parsed.data.mainBranch ?? (await deps.worktreeManager.detectDefaultBranch(canonicalRoot));
      const ws = deps.repo.createWorkspace({
        ...parsed.data,
        rootPath: canonicalRoot,
        mainBranch,
        acpConfig,
        allowBootstrapCommands: parsed.data.allowBootstrapCommands ?? false
      });
      return c.json(ws, 201);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to create workspace" }, 409);
    }
  });

  app.get("/api/workspaces/:id/branches", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const branches = await deps.worktreeManager.listLocalBranches(workspace.rootPath);
    return c.json({ branches });
  });

  app.put("/api/workspaces/:id/main-branch", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const parsed = UpdateMainBranchInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const { mainBranch } = parsed.data;
    const branches = await deps.worktreeManager.listLocalBranches(workspace.rootPath);
    if (!branches.includes(mainBranch)) return c.json({ error: "Local branch not found" }, 400);
    deps.repo.setWorkspaceMainBranch(workspace.id, mainBranch);
    const updated = deps.repo.getWorkspace(workspace.id)!;
    broadcast({ kind: "workspace.updated", workspace: updated });
    return c.json(updated);
  });

  app.put("/api/workspaces/:id/attached-folders", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const parsed = UpdateAttachedFoldersInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const normalize = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
      const existingByPath = new Map(workspace.attachedFolders.map((folder) => [normalize(folder.path), folder]));
      const kept: AttachedFolder[] = [];
      const toValidate: AttachedFolderInput[] = [];
      const slots: Array<{ kind: "kept"; index: number } | { kind: "validated"; index: number }> = [];
      const seenKeys = new Set<string>();
      for (const input of parsed.data.folders) {
        const key = normalize(input.path);
        const existing = existingByPath.get(key);
        const access = input.access ?? "read-only";
        if (existing && !(existing.access === "read-only" && access === "read-write")) {
          if (seenKeys.has(key)) throw Object.assign(new Error("Attached folders must be distinct and must not overlap."), { code: "BAD_REQUEST" });
          seenKeys.add(key);
          slots.push({ kind: "kept", index: kept.length });
          kept.push({ ...existing, label: input.label?.trim() || existing.label, access });
        } else {
          slots.push({ kind: "validated", index: toValidate.length });
          toValidate.push(input);
        }
      }
      const validated = toValidate.length > 0
        ? validateAttachedFolders(toValidate, {
          workspaceRoot: workspace.rootPath, dataDir: deps.dataDir, configDir: deps.configDir
        })
        : [];
      for (const entry of validated) {
        const entryKey = normalize(entry.path);
        if (kept.some((retained) => {
          const retainedKey = normalize(retained.path);
          const relA = path.relative(retainedKey, entryKey);
          const relB = path.relative(entryKey, retainedKey);
          const insideA = relA !== ".." && !relA.startsWith(`..${path.sep}`) && !path.isAbsolute(relA);
          const insideB = relB !== ".." && !relB.startsWith(`..${path.sep}`) && !path.isAbsolute(relB);
          return insideA || insideB;
        })) {
          throw Object.assign(new Error("Attached folders must be distinct and must not overlap."), { code: "BAD_REQUEST" });
        }
      }
      const folders = slots.map((slot) => (slot.kind === "kept" ? kept[slot.index]! : validated[slot.index]!));
      const updated = deps.repo.updateWorkspaceAttachedFolders(workspace.id, folders);
      broadcast({ kind: "workspace.updated", workspace: updated });
      return c.json({ workspace: updated });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  const { vaultSync } = deps;

  app.get("/api/vault/config", (c) => vaultSync
    ? c.json({ config: vaultSync.getConfig() })
    : c.json({ error: "Vault sync unavailable" }, 503));

  app.put("/api/vault/config", async (c) => {
    if (!vaultSync) return c.json({ error: "Vault sync unavailable" }, 503);
    const parsed = UpdateVaultConfigInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json({ config: await vaultSync.updateConfig(parsed.data) });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  app.put("/api/workspaces/:id/vault", async (c) => {
    const workspace = deps.repo.getWorkspace(c.req.param("id"));
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const parsed = UpdateWorkspaceVaultInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const { vaultSubpath } = parsed.data;
    if (vaultSubpath !== null) {
      const segments = vaultSubpath.replace(/\\/g, "/").split("/").filter(Boolean);
      if (segments.length === 0 || segments.every((seg) => seg === ".")) {
        return c.json({ error: "Choose a folder inside your vault, not the vault root itself." }, 400);
      }
      if (isForbiddenVaultRelPath(vaultSubpath)) {
        return c.json({ error: "Protected vault folders cannot be mapped." }, 403);
      }
    }
    const updated = deps.repo.updateWorkspaceVaultSubpath(workspace.id, vaultSubpath);
    broadcast({ kind: "workspace.updated", workspace: updated });
    return c.json({ workspace: updated });
  });

  app.get("/api/workspaces/:id/vault/syncs", (c) => {
    const id = c.req.param("id");
    if (!deps.repo.getWorkspace(id)) return c.json({ error: "Workspace not found" }, 404);
    if (!vaultSync) return c.json({ error: "Vault sync unavailable" }, 503);
    return c.json({ syncs: vaultSync.listSyncs(id) });
  });

  app.post("/api/workspaces/:id/vault/sync", async (c) => {
    const id = c.req.param("id");
    if (!deps.repo.getWorkspace(id)) return c.json({ error: "Workspace not found" }, 404);
    if (!vaultSync) return c.json({ error: "Vault sync unavailable" }, 503);
    const raw = await c.req.text();
    let input: unknown;
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = StartVaultSyncInputSchema.safeParse(input);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json({ sync: await vaultSync.proposeForTask(id, parsed.data) });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  for (const [action, method] of [["apply", "applySync"], ["discard", "discardSync"], ["undo", "undoSync"]] as const) {
    app.post(`/api/vault/syncs/:id/${action}`, async (c) => {
      if (!vaultSync) return c.json({ error: "Vault sync unavailable" }, 503);
      try {
        return c.json({ sync: await vaultSync[method](c.req.param("id")) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });
  }

  app.post("/api/workspaces/:id/sync-config", async (c) => {
    const raw = await c.req.text();
    let input: unknown;
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = SyncConfigInputSchema.safeParse(input);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const ws = deps.repo.getWorkspace(c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    try {
      const acpConfig = loadAcpConfig(ws.rootPath);
      const workspace = deps.repo.updateWorkspaceAcpConfig(ws.id, acpConfig, parsed.data?.allowBootstrapCommands);
      return c.json({ workspace, acpConfig });
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid .acp.yaml" }, 400);
    }
  });

  app.get("/api/workspaces/:id/setup", (c) => {
    const ws = deps.repo.getWorkspace(c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    if (!fs.statSync(ws.rootPath, { throwIfNoEntry: false })?.isDirectory()) return c.json({ error: "Workspace directory does not exist" }, 400);
    return c.json(detectProjectSetup(ws.rootPath));
  });

  app.post("/api/workspaces/:id/setup", async (c) => {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = SetupInputSchema.safeParse(input);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const ws = deps.repo.getWorkspace(c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    if (!fs.statSync(ws.rootPath, { throwIfNoEntry: false })?.isDirectory()) return c.json({ error: "Workspace directory does not exist" }, 400);
    try {
      writeAcpYamlExclusive(ws.rootPath, parsed.data.setup);
    } catch (err) {
      return codedError(c, err);
    }
    let acpConfig;
    try {
      acpConfig = loadAcpConfig(ws.rootPath);
    } catch {
      return c.json({ error: ".acp.yaml changed during setup; approval was not saved" }, 409);
    }
    if (!acpConfig || JSON.stringify(acpConfig) !== JSON.stringify(parsed.data.setup)) {
      return c.json({ error: ".acp.yaml changed during setup; approval was not saved" }, 409);
    }
    const workspace = deps.repo.updateWorkspaceAcpConfig(ws.id, acpConfig, parsed.data.approve);
    return c.json({ workspace, acpConfig }, 201);
  });

  app.get("/api/providers", (c) => c.json({ providers: deps.providerPool?.listStates() ?? [] }));

  const { accountLogins } = deps;
  if (accountLogins) {
    app.post("/api/accounts/logins", async (c) => {
      const parsed = StartAccountLoginInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json(accountLogins.start(parsed.data), 201);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.delete("/api/accounts/logins/:id", async (c) => {
      const cancelled = await accountLogins.cancel(c.req.param("id"));
      if (!cancelled) return c.json({ error: "Sign-in not found" }, 404);
      return c.json({ ok: true });
    });
  }

  app.get("/api/model-catalog", (c) => c.json(deps.providerPool?.modelCatalog() ?? []));

  app.get("/api/quota-notices", (c) => c.json({ notices: deps.quotaNotices?.list() ?? [] }));

  app.post("/api/quota-notices/:id/dismiss", (c) => {
    if (!deps.quotaNotices) return c.json({ error: "Quota notice is no longer active" }, 404);
    try {
      return c.json({ notice: deps.quotaNotices.dismiss(c.req.param("id")) });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  app.post("/api/providers/health-check", async (c) =>
    c.json({ providers: (await deps.providerPool?.runHealthChecks()) ?? [] })
  );

  app.post("/api/providers/:id/reset-cooldown", (c) => {
    const provider = deps.providerPool?.resetCooldown(c.req.param("id"));
    if (!provider) return c.json({ error: "Provider not found" }, 404);
    return c.json({ provider });
  });

  /** Suggestions and totals come from the last 30 days. */
  const routingReport = () => {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const loader = deps.routingConfigLoader;
    return {
      suggestions: loader ? suggestRouting(deps.repo.insights.listRunFacts(since), loader.getConfig().matrix) : [],
      totals: deps.repo.insights.listUsageTotals(since)
    };
  };

  app.get("/api/routing/suggestions", (c) => c.json(routingReport()));

  app.post("/api/routing/suggestions/apply", async (c) => {
    const parsed = RoutingSuggestionSchema.pick({ maxScore: true, from: true, to: true })
      .safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const loader = deps.routingConfigLoader;
    if (!loader) return c.json({ error: "Routing settings are not available" }, 404);
    if (!loader.reload()) return c.json({ error: "routing.yaml cannot be read. Fix the file, then try again." }, 409);
    const { maxScore, from, to } = parsed.data;
    const suggestion = routingReport().suggestions.find((s) => s.maxScore === maxScore
      && s.from.tier === from.tier && s.from.effort === from.effort && s.to.tier === to.tier && s.to.effort === to.effort);
    if (!suggestion) return c.json({ error: "That routing rule changed meanwhile. Look at the new suggestions." }, 409);
    try {
      await applyRoutingSuggestion(loader.filePath, suggestion);
    } catch (err: unknown) {
      return codedError(c, Object.assign(err as Error, { message: scrub((err as Error).message) }));
    }
    loader.reload();
    return c.json({ ok: true });
  });

  app.get("/api/tasks", (c) => c.json({ tasks: deps.repo.listTasks() }));

  app.get("/api/inbox", (c) => {
    const status = c.req.query("status");
    if (status && status !== "pending" && status !== "approved" && status !== "rejected" && status !== "dismissed") {
      return c.json({ error: "Invalid inbox status" }, 400);
    }
    return c.json({ items: deps.repo.listInboxItems(status ? { status: status as InboxItemStatus } : undefined) });
  });

  app.post("/api/inbox/:id/resolve", async (c) => {
    const parsed = ResolveInboxInputSchema.strict().safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const item = deps.repo.getInboxItem(c.req.param("id"));
    if (!item) return c.json({ error: "Inbox item not found" }, 404);
    if (item.status !== "pending") {
      return c.json({ error: "Inbox item is already resolved" }, 409);
    }
    try {
      const { decision, note, selection, switchToFullAuto } = parsed.data;
      const result = await deps.orchestrator.resolveInboxItem(item.id, decision, note, selection, switchToFullAuto);
      return c.json(result);
    } catch (err: unknown) {
      return codedError(c, err, 400);
    }
  });

  app.post("/api/tasks/dry-run", async (c) => {
    const parsed = CreateTaskInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const workspace = deps.repo.getWorkspace(parsed.data.workspaceId);
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const { workspaceId: _workspaceId, issue: _issue, pullRequest: _pullRequest, ...options } = parsed.data;
    try {
      return c.json(await deps.orchestrator.previewDryRun(workspace, options, true));
    } catch (err: unknown) {
      return codedError(c, err, 400);
    }
  });

  app.post("/api/tasks/:id/steer", async (c) => {
    const parsed = SteerTaskInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    const { instruction, skills, selection } = parsed.data;
    try {
      const { runId } = await deps.orchestrator.steerTask(task.id, instruction, skills, selection);
      return c.json<{ ok: true; runId: string | null }>({ ok: true, runId });
    } catch (err: unknown) {
      return codedError(c, err, 409);
    }
  });

  const { githubFlow } = deps;
  if (githubFlow) {
    app.get("/api/workspaces/:id/github", async (c) => {
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      return c.json(await githubFlow.state(workspace));
    });

    app.post("/api/workspaces/:id/github-entities", async (c) => {
      const parsed = ResolveGithubEntitiesInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      return c.json(await githubFlow.resolveEntities(workspace, parsed.data));
    });

    app.get("/api/workspaces/:id/pull-requests", async (c) => {
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      try {
        return c.json(await githubFlow.pullRequests(workspace));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/workspaces/:id/pull-requests/preview", async (c) => {
      const parsed = PullRequestPreviewInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      try {
        return c.json(await githubFlow.previewPullRequest(workspace, parsed.data));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/workspaces/:id/issues/preview", async (c) => {
      const parsed = IssuePreviewInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      try {
        return c.json(await githubFlow.preview(workspace, parsed.data));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/tasks/:id/pull-request/comments", async (c) => {
      const parsed = ReviewCommentsInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        const { added, updated, ...counts } = await githubFlow.reviewComments(c.req.param("id"), parsed.data.includeOutsiders);
        for (const comment of [...added, ...updated]) broadcast({ kind: "diff.comment.updated", comment });
        return c.json({ added: added.length, updated: updated.length, ...counts });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.get("/api/tasks/:id/pull-request/checks", async (c) => {
      try {
        return c.json({ checks: await githubFlow.failedChecks(c.req.param("id")) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/tasks/:id/pull-request/checks/fix", async (c) => {
      const parsed = FixChecksInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json(await githubFlow.fixChecks(c.req.param("id"), parsed.data.names), 201);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/tasks/:id/pull-request", async (c) => {
      try {
        return c.json(await githubFlow.publish(c.req.param("id")));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });
  }

  app.post("/api/tasks", async (c) => {
    const parsed = CreateTaskInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const workspace = deps.repo.getWorkspace(parsed.data.workspaceId);
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    const { workspaceId: _workspaceId, prompt: instruction, issue, pullRequest, ...options } = parsed.data;
    let prompt = instruction;
    let source;
    if (issue || pullRequest) {
      if (!githubFlow) return c.json({ error: "GitHub is not available" }, 404);
      try {
        workerChoice(deps.repo, workspace.id, options.chatSessionId);
        if (issue) prompt = await githubFlow.issuePrompt(workspace, issue, prompt);
        if (pullRequest) {
          const selected = await githubFlow.startFromPullRequest(workspace, pullRequest);
          source = selected.pullRequest;
          prompt = selected.prompt;
        }
      } catch (err: unknown) {
        return codedError(c, err);
      }
    }
    try {
      const result = await deps.orchestrator.startOrQueue(workspace, prompt, { ...options, issueNumber: issue?.number, pullRequest: source });
      return c.json(result, 201);
    } catch (err: unknown) {
      return codedError(c, err, 400);
    }
  });

  app.get("/api/tasks/:id", async (c) => {
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    const runs = deps.repo.listTaskRuns(task.id);
    const events = deps.repo.listEventsByTask(task.id);
    let diff = "";
    let diffError: string | undefined;
    if (task.worktreePath) {
      try {
        diff = await deps.worktreeManager.getDiff(task.worktreePath, taskDiffBase(task, deps.repo.getTaskWorkspace(task)?.mainBranch));
      } catch (error) {
        if (task.status !== "done") {
          const message = error instanceof Error ? error.message : String(error);
          diffError = scrub(`The changes could not be read: ${message}`);
        }
      }
    }
    return c.json({
      task,
      runs,
      events,
      diff,
      diffError,
      comments: deps.repo.listDiffComments(task.id),
      artifacts: deps.repo.listArtifactsByTask(task.id),
      inboxItems: deps.repo.listInboxItems({ taskId: task.id }),
      checkpoints: deps.checkpoints?.list(task.id) ?? [],
      mergeBlocker: task.status === "ready_to_merge" ? deps.mergeQueue?.blocker(task.workspaceId) ?? null : null
    });
  });

  const diffSummaryService = createTaskDiffSummaryService({
    repo: deps.repo,
    worktreeManager: deps.worktreeManager
  });

  app.get("/api/tasks/:id/diff-summary", async (c) => {
    const summary = await diffSummaryService.getSummary(c.req.param("id"));
    if (!summary) return c.json({ error: "Task not found" }, 404);
    return c.json(summary);
  });

  app.get("/api/tasks/:id/diff/file", async (c) => {
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    const worktree = task.worktreePath;
    if (!worktree) return c.json({ error: "Worktree not found" }, 404);
    const workspace = deps.repo.getTaskWorkspace(task);
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);

    const current = validateDiffRelPath(c.req.query("path"));
    const oldPath = c.req.query("oldPath");
    const previous = oldPath === undefined ? undefined : validateDiffRelPath(oldPath);
    if (current === null || previous === null) {
      return c.json({ error: "Invalid file path." }, 400);
    }
    const protectedFile = () => c.json({ error: "This file is protected and cannot be expanded." }, 403);
    try {
      const config = loadAcpConfig(workspace.rootPath);
      const denyPatterns = effectiveDenyPaths(config);
      const envTarget = config?.env.template ? config.env.target : undefined;
      const recorded = new Set(bootstrappedPaths(worktree).map((p) => path.resolve(worktree, p)));
      const isProtected = (rel: string): boolean => {
        const norm = process.platform === "win32" ? rel.replace(/\\/g, "/") : rel;
        if (matchDenyPath(norm, denyPatterns)) return true;
        const absolute = path.resolve(worktree, rel);
        if (envTarget && path.relative(path.resolve(worktree, envTarget), absolute) === "") return true;
        for (const entry of recorded) {
          const relative = path.relative(entry, absolute);
          if (relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
            return true;
          }
        }
        return false;
      };
      if (isProtected(current) || (previous && isProtected(previous))) return protectedFile();
      const realRoot = await fs.promises.realpath(worktree);
      const resolvedCurrent = await fs.promises.realpath(path.resolve(realRoot, current)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (resolvedCurrent && (!resolvedCurrent.startsWith(realRoot + path.sep) || isProtected(path.relative(realRoot, resolvedCurrent)))) {
        return protectedFile();
      }
      const base = taskDiffBase(task, workspace.mainBranch);
      const pairs = await deps.worktreeManager.listDiffFilePairs(worktree, base);
      const normalizePairPath = (value: string) => process.platform === "win32" ? value.replace(/\\/g, "/") : value;
      const entry = pairs.find((pair) => normalizePairPath(pair.path) === normalizePairPath(current));
      if (!entry) return c.json({ error: "File not found in this diff." }, 404);
      if (previous !== undefined && normalizePairPath(previous) !== normalizePairPath(entry.oldPath)) {
        return c.json({ error: "File pair does not match this diff." }, 404);
      }
      if (isProtected(entry.oldPath)) return protectedFile();
      return c.json(await deps.worktreeManager.readDiffFileContents(
        worktree, base, entry.path, entry.oldPath, { isProtected }
      ));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "FORBIDDEN") return protectedFile();
      if (code === "BAD_REQUEST") return codedError(c, err);
      return c.json({ error: "Could not read diff file." }, 500);
    }
  });

  app.patch("/api/tasks/:id/selection", async (c) => {
    const parsed = UpdateSelectionInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      const task = deps.orchestrator.updateSelection(c.req.param("id"), parsed.data);
      // A queued task may have been waiting for this choice.
      void deps.scheduler?.tick(task.workspaceId);
      return c.json({ task });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  app.post("/api/checkpoints/:id/rewind", async (c) => {
    const parsed = RewindInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    try {
      return c.json(await deps.orchestrator.rewind(c.req.param("id"), parsed.data), 201);
    } catch (err: unknown) {
      const { code } = err as { code?: string };
      const status = code === "NOT_FOUND" ? 404 : ["CONFLICT", "REPO_DIRTY", "NO_MEMBERSHIP", "UNLANDED"].includes(code ?? "") ? 409 : 400;
      return c.json({ error: err instanceof Error ? err.message : "Failed to start task" }, status);
    }
  });

  app.get("/api/rebase-status", (c) => c.json({ items: deps.rebaseWatcher?.statuses() ?? {} }));

  app.post("/api/tasks/:id/update-from-main", async (c) => {
    if (!deps.rebaseWatcher) return c.json({ error: "Not available" }, 404);
    try {
      return c.json(await deps.rebaseWatcher.updateFromMain(c.req.param("id")));
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  app.get("/api/tasks/:id/artifacts", (c) => {
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    return c.json({ artifacts: deps.repo.listArtifactsByTask(task.id) });
  });

  app.post("/api/tasks/:id/verify", async (c) => {
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    try {
      const artifact = await deps.orchestrator.runManualVerify(task.id);
      return c.json({ artifact });
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Verification failed" }, 400);
    }
  });

  const { mergeQueue } = deps;
  if (mergeQueue) {
    app.post("/api/tasks/:id/enqueue-merge", (c) => {
      try {
        return c.json({ task: mergeQueue.enqueue(c.req.param("id")) }, 202);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });
  }

  app.post("/api/tasks/:id/comments", async (c) => {
    const parsed = CreateDiffCommentInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    const { triggerFix, ...input } = parsed.data;
    if (triggerFix) {
      try {
        // Before it is saved: the draft stays open to be shortened, and sending it again must not add a second comment.
        await deps.orchestrator.checkCommentFits(task, input);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    }
    const comment = deps.repo.createDiffComment({ taskId: task.id, ...input });
    broadcast({ kind: "diff.comment.updated", comment });
    if (!triggerFix) return c.json({ comment, run: null }, 201);
    try {
      return c.json(await deps.orchestrator.runDiffCommentFix(task.id, comment.id), 201);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to start fix run", comment }, 409);
    }
  });

  app.post("/api/tasks/:id/comments/:commentId/fix", async (c) => {
    const existing = deps.repo.getDiffComment(c.req.param("commentId"));
    if (!existing || existing.taskId !== c.req.param("id")) return c.json({ error: "Comment not found" }, 404);
    try {
      return c.json(await deps.orchestrator.runDiffCommentFix(existing.taskId, existing.id), 201);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to start fix run" }, 409);
    }
  });

  app.patch("/api/tasks/:id/comments/:commentId", async (c) => {
    const parsed = UpdateDiffCommentInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const existing = deps.repo.getDiffComment(c.req.param("commentId"));
    if (!existing || existing.taskId !== c.req.param("id")) return c.json({ error: "Comment not found" }, 404);
    const comment = deps.repo.updateDiffCommentStatus(existing.id, parsed.data.status)!;
    broadcast({ kind: "diff.comment.updated", comment });
    return c.json({ comment });
  });

  app.post("/api/tasks/:id/stop", async (c) => {
    const stopped = await deps.orchestrator.stopTask(c.req.param("id"));
    if (!stopped) return c.json({ error: "No active run for task" }, 404);
    return c.json({ ok: true });
  });

  const deleting = new Set<string>();

  app.post("/api/tasks/:id/archive", async (c) => {
    const parsed = ArchiveTaskInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: "Invalid archive request." }, 400);
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    if (parsed.data.archived && task.status !== "done" && task.status !== "failed") {
      return c.json({ error: "Only a finished task can be archived." }, 409);
    }
    if (deleting.has(task.id)) return c.json({ error: "Task deletion is already in progress." }, 409);
    const updated = deps.repo.setTaskArchived(task.id, parsed.data.archived)!;
    broadcast({ kind: "task.updated", task: updated });
    return c.json({ task: updated });
  });

  const deleteItem = async (c: Context, chatId?: string) => {
    const { repo, orchestrator, leadChat } = deps;
    const body = await c.req.text();
    const parsed = DeleteInputSchema.safeParse(body ? await c.req.json().catch(() => null) : {});
    if (!parsed.success) return c.json({ error: "Invalid deletion confirmation." }, 400);
    const session = chatId ? repo.getChatSession(chatId) : null;
    if (chatId && !session) return c.json({ error: "Chat not found." }, 404);
    const ids = chatId ? repo.listTasksByChatSession(chatId).map((task) => task.id) : [c.req.param("id")!];
    if (session?.status === "running" && !parsed.data.stopRunning) {
      return c.json({ code: "CONFLICT", error: "Confirm stopping the running chat before deleting it." }, 409);
    }
    if (ids.some((id) => deleting.has(id))) {
      return c.json({ code: "CONFLICT", error: "Task deletion is already in progress." }, 409);
    }
    let reserved = false;
    let releaseMerges: (() => void) | undefined;
    const withFiles = ids.flatMap((id) => { const task = repo.getTask(id); return task?.worktreePath ? [task] : []; });
    try {
      for (const id of ids) orchestrator.checkTaskDeletion(id, parsed.data);
      repo.checkDeletionReferences(ids, chatId);
      if (chatId) repo.beginChatDeletion(chatId);
      reserved = true;
      for (const id of ids) deleting.add(id);
      // Before the first await, so that no queued merge starts while the deletion is prepared.
      releaseMerges = orchestrator.holdMerges(ids);
      if (chatId) await leadChat!.prepareChatDeletion(chatId);
      // All folders are checked before the first one is removed.
      for (const task of withFiles) await orchestrator.assertTaskFilesRemovable(task.id);
      for (const id of ids) await orchestrator.prepareTaskDeletion(id, parsed.data);
      for (const chat of repo.deleteRows(ids, chatId)) broadcast({ kind: "chat.session.updated", session: chat });
      for (const taskId of ids) broadcast({ kind: "task.deleted", taskId });
      if (chatId) {
        deps.checkProposals?.clearChat(chatId);
        broadcast({ kind: "chat.session.deleted", chatSessionId: chatId });
      }
      return c.json({ ok: true });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      const status = code === "NOT_FOUND" ? 404 : code === "CONFLICT" ? 409 : 500;
      let message = err instanceof Error ? err.message : "Could not delete this item. Try again.";
      const gone = withFiles.filter((task) => repo.getTask(task.id)?.worktreePath === null);
      if (gone.length > 0) {
        message += ` Nothing was removed from the list, but the files of these tasks are already deleted: ${
          gone.map((task) => `"${task.prompt.slice(0, 60)}" (${task.id})`).join(", ")}.`;
      }
      return c.json({ code: status === 500 ? "DELETE_FAILED" : code, error: scrub(message) }, status);
    } finally {
      releaseMerges?.();
      if (reserved) {
        for (const id of ids) {
          orchestrator.releaseTaskDeletion(id);
          deleting.delete(id);
        }
        if (chatId) {
          leadChat!.releaseChatDeletion(chatId);
          repo.endChatDeletion(chatId);
        }
      }
    }
  };
  app.delete("/api/tasks/:id", (c) => deleteItem(c));

  app.post("/api/tasks/:id/discard", async (c) => {
    try {
      return c.json({ task: await deps.orchestrator.discardTask(c.req.param("id")) });
    } catch (err: unknown) {
      return codedError(c, err);
    }
  });

  app.get("/api/runs/:id/logs", (c) => {
    const run = deps.repo.getTaskRun(c.req.param("id"));
    if (!run) return c.json({ error: "Run not found" }, 404);
    const fromOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(fromOffset) ? Math.max(0, Math.trunc(fromOffset)) : 0;
    return c.json({ runId: run.id, ...readRunLogsWithOffsets(run.logPath, offset) });
  });

  app.get("/api/workspaces/:id/memory", (c) => {
    const workspaceId = c.req.param("id");
    if (!deps.repo.getWorkspace(workspaceId)) return c.json({ error: "Workspace not found" }, 404);
    const kind = MemoryKindSchema.optional().safeParse(c.req.query("kind") || undefined);
    if (!kind.success) return c.json({ error: "Invalid memory kind" }, 400);
    const opts = { kind: kind.data, includeSuperseded: c.req.query("includeSuperseded") === "true" };
    const query = c.req.query("q")?.trim();
    const items = query
      ? deps.repo.searchMemoryItems(workspaceId, query, opts)
      : deps.repo.listMemoryItems(workspaceId, opts);
    return c.json({ items });
  });

  app.post("/api/workspaces/:id/memory", async (c) => {
    const parsed = CreateMemoryInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const workspaceId = c.req.param("id");
    if (!deps.repo.getWorkspace(workspaceId)) return c.json({ error: "Workspace not found" }, 404);
    const { title, content, tags, sourceTaskId } = parsed.data;
    if (sourceTaskId && deps.repo.getTask(sourceTaskId)?.workspaceId !== workspaceId) {
      return c.json({ error: "Source task not found in this workspace" }, 400);
    }
    const item = deps.repo.createMemoryItem({
      ...parsed.data, workspaceId, title: scrub(title), content: scrub(content), tags: tags.map(scrub)
    });
    broadcast({ kind: "memory.updated", item });
    return c.json({ item }, 201);
  });

  app.post("/api/memory/:id/supersede", async (c) => {
    const parsed = SupersedeMemoryInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const old = deps.repo.getMemoryItem(c.req.param("id"));
    if (!old) return c.json({ error: "Memory item not found" }, 404);
    if (old.status === "superseded") return c.json({ error: "Memory item already superseded" }, 409);
    const { title, content, tags, sourceTaskId } = parsed.data;
    if (sourceTaskId && deps.repo.getTask(sourceTaskId)?.workspaceId !== old.workspaceId) {
      return c.json({ error: "Source task not found in this workspace" }, 400);
    }
    const result = deps.repo.supersedeMemoryItem(old.id, {
      ...parsed.data, title: scrub(title), content: scrub(content), tags: tags.map(scrub)
    });
    broadcast({ kind: "memory.updated", item: result.superseded });
    broadcast({ kind: "memory.updated", item: result.replacement });
    return c.json(result);
  });

  const { playbooks } = deps;
  if (playbooks) {
    app.get("/api/workspaces/:id/playbooks", (c) => {
      const workspaceId = c.req.param("id");
      if (!deps.repo.getWorkspace(workspaceId)) return c.json({ error: "Workspace not found" }, 404);
      return c.json({ playbooks: playbooks.list(workspaceId) });
    });

    app.post("/api/workspaces/:id/playbooks/:signature/save", async (c) => {
      const parsed = SavePlaybookInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        playbooks.save(c.req.param("id"), c.req.param("signature"), parsed.data);
      } catch (err: unknown) {
        return codedError(c, Object.assign(err as Error, { message: scrub((err as Error).message) }));
      }
      return c.json({ ok: true });
    });

    app.post("/api/workspaces/:id/playbooks/:signature/dismiss", (c) => {
      try {
        playbooks.dismiss(c.req.param("id"), c.req.param("signature"));
      } catch (err: unknown) {
        return codedError(c, err);
      }
      return c.json({ ok: true });
    });
  }

  const { leadChat } = deps;
  if (leadChat) {
    app.get("/api/workspaces/:id/chats", (c) => {
      const workspaceId = c.req.param("id");
      if (!deps.repo.getWorkspace(workspaceId)) return c.json({ error: "Workspace not found" }, 404);
      return c.json({ sessions: deps.repo.listChatSessions(workspaceId) });
    });

    app.post("/api/workspaces/:id/chats", async (c) => {
      const parsed = CreateChatSessionInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      try {
        return c.json({ session: leadChat.createSession(workspace, parsed.data) }, 201);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.get("/api/chats/:id", (c) => {
      const session = deps.repo.getChatSession(c.req.param("id"));
      if (!session) return c.json({ error: "Chat session not found" }, 404);
      return c.json({
        session,
        messages: deps.repo.listChatMessages(session.id),
        tasks: deps.repo.listTasksByChatSession(session.id)
      });
    });

    app.delete("/api/chats/:id", (c) => deleteItem(c, c.req.param("id")));

    app.patch("/api/chats/:id", async (c) => {
      const parsed = UpdateChatSessionInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ session: leadChat.updateSession(c.req.param("id"), parsed.data) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/chats/:id/branch", async (c) => {
      const parsed = BranchChatInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ session: leadChat.branchSession(c.req.param("id"), parsed.data.messageId) }, 201);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/chats/:id/messages", async (c) => {
      const parsed = SendChatMessageInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json(await leadChat.sendMessage(c.req.param("id"), parsed.data.content, parsed.data.skills));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.put("/api/chats/:id/queued", async (c) => {
      const parsed = SendChatMessageInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ session: await leadChat.queueMessage(c.req.param("id"), parsed.data.content, parsed.data.skills) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.delete("/api/chats/:id/queued", (c) => {
      try {
        return c.json(leadChat.dropQueued(c.req.param("id")));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/chats/:id/queued/send", (c) => {
      try {
        return c.json({ session: leadChat.sendQueuedNow(c.req.param("id")) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/chats/:id/continue", async (c) => {
      const parsed = ContinueModelInputSchema.strict().safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ session: await leadChat.continueTurn(c.req.param("id"), parsed.data) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/chats/:id/stop", async (c) => {
      const stopped = await leadChat.stopSession(c.req.param("id"));
      if (!stopped) return c.json({ error: "No active turn for chat session" }, 404);
      return c.json({ ok: true });
    });

    app.post("/api/chats/:id/summarize-task", async (c) => {
      const body = (await c.req.json().catch(() => undefined)) as { taskId?: unknown } | undefined;
      if (typeof body?.taskId !== "string" || !body.taskId) return c.json({ error: "taskId is required" }, 400);
      try {
        return c.json(await leadChat.summarizeTask(c.req.param("id"), body.taskId));
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });
  }

  app.get("/api/chats/:id/usage", (c) => {
    const chatId = c.req.param("id");
    if (!deps.repo.getChatSession(chatId)) return c.json({ error: "Chat session not found" }, 404);
    return c.json(deps.repo.insights.chatUsage(chatId));
  });

  const { checkProposals, specEngine } = deps;
  if (checkProposals) {
    app.get("/api/chats/:id/checks", (c) => {
      const chatId = c.req.param("id");
      if (!deps.repo.getChatSession(chatId)) return c.json({ error: "Chat session not found" }, 404);
      return c.json({ checks: checkProposals.list(chatId) });
    });

    for (const action of ["run", "dismiss"] as const) {
      app.post(`/api/chats/:id/checks/:checkId/${action}`, async (c) => {
        const { id: chatId, checkId } = c.req.param();
        if (!deps.repo.getChatSession(chatId)) return c.json({ error: "Chat session not found" }, 404);
        if (deps.repo.isChatBeingDeleted(chatId)) return c.json({ error: "Chat session is being deleted" }, 409);
        try {
          return c.json({ check: await checkProposals[action](chatId, checkId) });
        } catch (error) {
          return codedError(c, error);
        }
      });
    }
  }

  if (specEngine) {
    app.get("/api/workspaces/:id/specs", (c) => {
      const workspaceId = c.req.param("id");
      if (!deps.repo.getWorkspace(workspaceId)) return c.json({ error: "Workspace not found" }, 404);
      return c.json({ specs: deps.repo.listSpecArtifacts(workspaceId) });
    });

    app.post("/api/workspaces/:id/specs", async (c) => {
      const parsed = CreateSpecInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      const workspace = deps.repo.getWorkspace(c.req.param("id"));
      if (!workspace) return c.json({ error: "Workspace not found" }, 404);
      const { chatSessionId, issue, selection } = parsed.data;
      let { request } = parsed.data;
      try {
        workerChoice(deps.repo, workspace.id, chatSessionId);
        if (issue) {
          if (!deps.githubFlow) return c.json({ error: "GitHub is not available" }, 404);
          request = await deps.githubFlow.issuePrompt(workspace, issue, request, SPEC_ISSUE_CHARS);
        }
        return c.json({ spec: specEngine.start(workspace, { request, chatSessionId, issue, selection }) }, 202);
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.patch("/api/specs/:id/selection", async (c) => {
      const parsed = UpdateSelectionInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ spec: specEngine.updateSelection(c.req.param("id"), parsed.data) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/specs/:id/continue", async (c) => {
      const parsed = ContinueModelInputSchema.strict().safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        return c.json({ spec: await specEngine.continueSpec(c.req.param("id"), parsed.data) });
      } catch (err: unknown) {
        return codedError(c, err);
      }
    });

    app.post("/api/specs/:id/approve", async (c) => {
      const parsed = ApproveSpecInputSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
      try {
        // One transaction: an approved spec without tasks could never be approved again.
        const spec = deps.repo.runInTransaction(() => {
          const approved = specEngine.approve(c.req.param("id"), parsed.data);
          deps.scheduler?.materialize(approved);
          return deps.repo.getArtifact(approved.id)!;
        });
        // Not awaited: bootstrapping worktrees can take minutes.
        void deps.scheduler?.tick(spec.workspaceId);
        return c.json({ spec });
      } catch (err: unknown) {
        // approve() already announced a status that may have been rolled back.
        const artifact = deps.repo.getArtifact(c.req.param("id"));
        if (artifact?.kind === "spec") broadcast({ kind: "artifact.updated", artifact });
        return codedError(c, err);
      }
    });
  }

  const installer = deps.skills && new SkillInstaller({ repo: deps.repo, skills: deps.skills, onBroadcast: broadcast });
  void installer?.removeOrphans();
  const mcpDeps = { repo: deps.repo, dataDir: deps.dataDir, orchestrator: deps.orchestrator, onBroadcast: broadcast, specEngine, checkProposals,
    isReportTurn: (id: string) => leadChat?.isReportTurn(id) ?? false,
    attemptId: (id: string) => leadChat?.attemptId(id),
    turnId: (id: string) => leadChat?.turnId(id),
    turnSkills: (id: string) => leadChat?.turnSkills(id) ?? [], skills: deps.skills, installer };
  if (deps.skills && installer) registerSkillRoutes(app, deps.skills, installer, broadcast);
  app.all("/mcp/worker", (c) => handleMcpHttpRequest("worker", c.req.raw, mcpDeps));
  app.all("/mcp/lead", (c) => handleMcpHttpRequest("lead", c.req.raw, mcpDeps));

  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_evt, ws) {
        sockets.add(ws);
      },
      onClose(_evt, ws) {
        sockets.delete(ws);
      }
    }))
  );

  app.get(
    "/ws/terminal",
    upgradeWebSocket((c) => {
      const taskId = c.req.query("taskId") ?? "";
      let sessionId: string | null = null;
      return {
        onOpen(_evt, ws) {
          const task = deps.repo.getTask(taskId);
          const cwd = task?.worktreePath ? resolveWorktree(deps.dataDir, task.worktreePath) : null;
          if (!task || !cwd || !deps.ptyManager) {
            ws.close(1008, "Terminal unavailable for task");
            return;
          }
          try {
            sessionId = deps.ptyManager.createSession(
              task.id,
              cwd,
              (data) => ws.send(data),
              () => ws.close(1000, "Terminal exited")
            ).id;
          } catch (err: unknown) {
            console.error("[acp-daemon] terminal spawn rejected:", err);
            ws.close(1013, "Terminal session unavailable");
          }
        },
        onMessage(evt) {
          const msg = parseTerminalMessage(evt.data);
          if (!sessionId || !msg) return;
          if (msg.type === "input" && typeof msg.data === "string") {
            deps.ptyManager?.write(sessionId, msg.data);
          } else if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") {
            deps.ptyManager?.resize(sessionId, msg.cols, msg.rows);
          }
        },
        onClose() {
          if (sessionId) deps.ptyManager?.kill(sessionId);
        }
      };
    })
  );

  app.get(
    "/ws/account-login",
    upgradeWebSocket((c) => {
      const loginId = c.req.query("loginId") ?? "";
      let attached = false;
      return {
        onOpen(_evt, ws) {
          if (!accountLogins) {
            ws.close(1008, "Sign-in unavailable");
            return;
          }
          accountLogins.attach(loginId, ws);
          // A rejected duplicate closes synchronously and must not disconnect the attached client.
          attached = ws.readyState === 1;
        },
        onMessage(evt) {
          if (!attached) return;
          const msg = parseTerminalMessage(evt.data);
          if (msg?.type === "input" && typeof msg.data === "string") {
            accountLogins?.write(loginId, msg.data);
          } else if (msg?.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number" &&
            Number.isInteger(msg.cols) && Number.isInteger(msg.rows) &&
            msg.cols > 0 && msg.cols <= MAX_PTY_DIMENSION && msg.rows > 0 && msg.rows <= MAX_PTY_DIMENSION) {
            accountLogins?.resize(loginId, msg.cols, msg.rows);
          }
        },
        onClose() {
          if (attached) accountLogins?.onDisconnect(loginId);
        }
      };
    })
  );

  return { app, injectWebSocket, broadcast };
}
