import path from "node:path";
import readline from "node:readline";
import type { AdapterContract, Task, TaskRun, Workspace, WsServerMessage } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { killProcessTree, spawnProcess, type WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { JsonlLogWriter } from "../storage/jsonl-logger.js";

export interface RunOrchestratorDeps {
  repo: DaemonRepository;
  worktreeManager: WorktreeManager;
  dataDir: string;
  resolveAdapter?: (id: string) => AdapterContract;
  onBroadcast?: (msg: WsServerMessage) => void;
}

interface ActiveRun {
  runId: string;
  pid: number;
  stopRequested: boolean;
  writer: JsonlLogWriter;
}

export class RunOrchestrator {
  private readonly activeByTask = new Map<string, ActiveRun>();
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private broadcast: (msg: WsServerMessage) => void;

  constructor(private readonly deps: RunOrchestratorDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
    this.broadcast = deps.onBroadcast ?? (() => {});
  }

  setBroadcaster(fn: (msg: WsServerMessage) => void): void {
    this.broadcast = fn;
  }

  async startTask(workspace: Workspace, prompt: string, providerId: string): Promise<{ task: Task; run: TaskRun }> {
    const adapter = this.resolveAdapter(providerId);
    const task = this.deps.repo.createTask({ workspaceId: workspace.id, prompt });

    const wtRoot = path.join(this.deps.dataDir, "worktrees", workspace.id);
    let worktreePath: string;
    let branchName: string;
    try {
      const created = await this.deps.worktreeManager.createWorktree({
        repoPath: workspace.rootPath,
        baseBranch: workspace.mainBranch,
        taskId: task.id,
        worktreeRoot: wtRoot
      });
      worktreePath = created.worktreePath;
      branchName = created.branchName;
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      const failedTask = this.deps.repo.runInTransaction(() => {
        const t = this.deps.repo.updateTaskStatus(task.id, "failed")!;
        const ev = this.deps.repo.appendEvent({
          taskId: task.id,
          runId: null,
          type: "run.error",
          payload: { message: error.message, code: "WORKTREE_ERROR" },
          logOffset: null
        });
        this.broadcast({ kind: "event", event: ev });
        return t;
      });
      this.broadcast({ kind: "task.updated", task: failedTask });
      throw error;
    }

    const { updatedTask, tempRun } = this.deps.repo.runInTransaction(() => {
      this.deps.repo.setTaskWorktree(task.id, worktreePath, branchName);
      const t = this.deps.repo.updateTaskStatus(task.id, "running")!;
      const r = this.deps.repo.createTaskRun({
        taskId: task.id,
        provider: adapter.id,
        pid: null,
        logPath: path.join(this.deps.dataDir, "runs", `${task.id}-${Date.now()}.jsonl`)
      });
      return { updatedTask: t, tempRun: r };
    });
    const writer = new JsonlLogWriter(tempRun.logPath);
    let settled = false;

    const failAndRollback = async (err: Error) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(task.id);
      try {
        writer.close();
      } catch {
        // Ignore double close
      }
      const errCode = (err as NodeJS.ErrnoException).code ?? "SPAWN_ERROR";
      const failedTask = this.deps.repo.runInTransaction(() => {
        this.deps.repo.finishTaskRun(tempRun.id, "failed", null);
        this.deps.repo.clearTaskWorktree(task.id);
        const t = this.deps.repo.updateTaskStatus(task.id, "failed")!;
        const ev = this.deps.repo.appendEvent({
          taskId: task.id,
          runId: tempRun.id,
          type: "run.error",
          payload: { message: err.message, code: errCode },
          logOffset: null
        });
        this.broadcast({ kind: "event", event: ev });
        return t;
      });
      this.broadcast({ kind: "task.updated", task: failedTask });
      try {
        await this.deps.worktreeManager.removeWorktree(workspace.rootPath, worktreePath, branchName);
      } catch {
        // Best-effort rollback of freshly created worktree
      }
    };

    let cmd;
    let child;
    try {
      cmd = adapter.buildCommand({ cwd: worktreePath, prompt });
      child = spawnProcess(cmd.command, cmd.args, { cwd: cmd.cwd });
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      await failAndRollback(error);
      throw error;
    }

    // Keep the error listener installed across the spawn handshake.
    let spawnError: Error | null = null;
    let ready = false;
    const spawned = await new Promise<boolean>((resolve) => {
      child.on("error", (err: Error) => {
        spawnError = err;
        if (!ready) {
          resolve(false);
        } else {
          void failAndRollback(err).catch((rollbackError: unknown) => {
            console.error("[acp-daemon] run rollback failed:", rollbackError);
          });
        }
      });
      child.once("spawn", () => resolve(true));
    });

    if (!spawned || spawnError || !child.pid) {
      const error = spawnError ?? new Error(`Failed to spawn adapter binary: ${cmd.command}`);
      await failAndRollback(error);
      throw error;
    }

    ready = true;

    this.deps.repo.updateTaskRunPid(tempRun.id, child.pid);
    const run: TaskRun = { ...tempRun, pid: child.pid };
    const active: ActiveRun = { runId: run.id, pid: child.pid, stopRequested: false, writer };
    this.activeByTask.set(task.id, active);

    const startEv = this.deps.repo.appendEvent({
      taskId: task.id,
      runId: run.id,
      type: "run.started",
      payload: { provider: adapter.id, pid: child.pid, branchName },
      logOffset: 0
    });
    this.broadcast({ kind: "task.updated", task: updatedTask });
    this.broadcast({ kind: "event", event: startEv });

    const wireStream = (stream: "stdout" | "stderr", readable: NodeJS.ReadableStream | null) => {
      if (!readable) return;
      const rl = readline.createInterface({ input: readable });
      rl.on("line", (line) => {
        if (settled) return;
        const { offset } = writer.append({ ts: new Date().toISOString(), stream, line });
        this.broadcast({ kind: "run.chunk", taskId: task.id, runId: run.id, stream, line, offset });
        const parsed = adapter.parseLine(line, stream);
        if (!parsed.highSignal) return;
        const ev = this.deps.repo.appendEvent({
          taskId: task.id,
          runId: run.id,
          type: parsed.type,
          payload: { summary: parsed.summary, stream },
          logOffset: offset
        });
        this.broadcast({ kind: "event", event: ev });
      });
    };

    wireStream("stdout", child.stdout);
    wireStream("stderr", child.stderr);

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(task.id);
      try {
        writer.close();
      } catch {
        // Ignore double close
      }
      const runStatus = active.stopRequested ? "stopped" : code === 0 ? "completed" : "failed";
      const taskStatus = active.stopRequested ? "failed" : code === 0 ? "done" : "failed";
      const finalTask = this.deps.repo.runInTransaction(() => {
        this.deps.repo.finishTaskRun(run.id, runStatus, code);
        const t = this.deps.repo.updateTaskStatus(task.id, taskStatus)!;
        const ev = this.deps.repo.appendEvent({
          taskId: task.id,
          runId: run.id,
          type: active.stopRequested ? "run.stopped" : "run.exited",
          payload: { exitCode: code },
          logOffset: null
        });
        this.broadcast({ kind: "event", event: ev });
        return t;
      });
      this.broadcast({ kind: "task.updated", task: finalTask });
    });

    return { task: updatedTask, run };
  }

  async stopTask(taskId: string): Promise<boolean> {
    const active = this.activeByTask.get(taskId);
    if (!active) return false;
    active.stopRequested = true;
    await killProcessTree(active.pid, 600);
    return true;
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.activeByTask.keys());
    await Promise.all(ids.map((id) => this.stopTask(id)));
  }
}
