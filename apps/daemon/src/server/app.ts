import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { CreateTaskInputSchema, CreateWorkspaceInputSchema, type WsServerMessage } from "@acp/shared";
import type { WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import type { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { readRunLogs } from "../storage/jsonl-logger.js";
import { createSecurityMiddleware } from "./auth-middleware.js";

export interface DaemonAppDeps {
  repo: DaemonRepository;
  orchestrator: RunOrchestrator;
  worktreeManager: WorktreeManager;
  token: string;
}

export function createDaemonApp(deps: DaemonAppDeps) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const sockets = new Set<{ send: (data: string) => void }>();

  const broadcast = (msg: WsServerMessage) => {
    const encoded = JSON.stringify(msg);
    for (const ws of sockets) {
      try {
        ws.send(encoded);
      } catch {
        sockets.delete(ws);
      }
    }
  };

  deps.orchestrator.setBroadcaster(broadcast);
  app.use("*", createSecurityMiddleware(deps.token));

  app.get("/health", (c) =>
    c.json({ ok: true, pid: process.pid, uptimeMs: Math.round(process.uptime() * 1000) })
  );

  app.get("/api/workspaces", (c) => c.json({ workspaces: deps.repo.listWorkspaces() }));

  app.post("/api/workspaces", async (c) => {
    const parsed = CreateWorkspaceInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    let canonicalRoot: string;
    try {
      canonicalRoot = await deps.worktreeManager.validateRepo(parsed.data.rootPath);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid git repository" }, 400);
    }
    try {
      const mainBranch =
        parsed.data.mainBranch ?? (await deps.worktreeManager.detectDefaultBranch(canonicalRoot));
      const ws = deps.repo.createWorkspace({ ...parsed.data, rootPath: canonicalRoot, mainBranch });
      return c.json(ws, 201);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to create workspace" }, 409);
    }
  });

  app.get("/api/tasks", (c) => c.json({ tasks: deps.repo.listTasks() }));

  app.post("/api/tasks", async (c) => {
    const parsed = CreateTaskInputSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    const workspace = deps.repo.getWorkspace(parsed.data.workspaceId);
    if (!workspace) return c.json({ error: "Workspace not found" }, 404);
    try {
      const result = await deps.orchestrator.startTask(workspace, parsed.data.prompt, parsed.data.provider);
      return c.json(result, 201);
    } catch (err: unknown) {
      return c.json({ error: err instanceof Error ? err.message : "Failed to start task" }, 400);
    }
  });

  app.get("/api/tasks/:id", async (c) => {
    const task = deps.repo.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    const runs = deps.repo.listTaskRuns(task.id);
    const events = deps.repo.listEventsByTask(task.id);
    let diff = "";
    if (task.worktreePath) {
      try {
        diff = await deps.worktreeManager.getDiff(task.worktreePath);
      } catch {
        diff = "";
      }
    }
    return c.json({ task, runs, events, diff });
  });

  app.post("/api/tasks/:id/stop", async (c) => {
    const stopped = await deps.orchestrator.stopTask(c.req.param("id"));
    if (!stopped) return c.json({ error: "No active run for task" }, 404);
    return c.json({ ok: true });
  });

  app.get("/api/runs/:id/logs", (c) => {
    const run = deps.repo.getTaskRun(c.req.param("id"));
    if (!run) return c.json({ error: "Run not found" }, 404);
    const fromOffset = Number(c.req.query("offset") ?? 0);
    const entries = readRunLogs(run.logPath, Number.isFinite(fromOffset) ? fromOffset : 0);
    return c.json({ runId: run.id, entries });
  });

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

  return { app, injectWebSocket, broadcast };
}
