import fs from "node:fs";
import path from "node:path";
import { isProcessAlive, killProcessTree, processStartTime, type WorktreeManager } from "@acp/core";
import type { TaskRun } from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";
import { listFiles } from "./prepare-branch.js";

// Clocks and process times are only this exact, and some systems report whole seconds.
const START_TOLERANCE_MS = 2000;

/** After a crash or reboot the PID may belong to another program. Null when that cannot be told. */
async function isRunProcess(repo: DaemonRepository, run: TaskRun, pid: number): Promise<boolean | null> {
  // The run row is written just before the process is spawned, this event just after.
  const started = repo.listEventsByTask(run.taskId).find((event) => event.runId === run.id && event.type === "run.started");
  const createdAt = started && (await processStartTime(pid));
  if (!createdAt) return null;
  return createdAt >= Date.parse(run.startedAt) - START_TOLERANCE_MS && createdAt <= Date.parse(started.createdAt) + START_TOLERANCE_MS;
}

/** Only signal a live process when both parts of its recorded identity match. */
async function clearInterruptedAttempt(pid: unknown, startedAt: unknown): Promise<boolean> {
  if (typeof pid !== "number") return false;
  if (!isProcessAlive(pid)) return true;
  if (typeof startedAt !== "number") return false;
  const currentStart = await processStartTime(pid);
  if (!isProcessAlive(pid)) return true;
  if (currentStart !== startedAt) return false;
  try {
    await killProcessTree(pid, 500);
  } catch {
    return false;
  }
  return !isProcessAlive(pid);
}

export async function reconcileOnStartup(
  repo: DaemonRepository,
  worktreeManager: WorktreeManager,
  dataDir?: string
): Promise<number> {
  for (const ws of repo.listWorkspaces()) {
    // Best effort: the repository may have been moved or deleted.
    const mainBranch = await worktreeManager.repairBranchName(ws.rootPath, ws.mainBranch).catch(() => ws.mainBranch);
    if (mainBranch !== ws.mainBranch) repo.setWorkspaceMainBranch(ws.id, mainBranch);
  }

  const quotaPausedTaskIds = new Set(repo.listInboxItems({ status: "pending" })
    .filter((item) => item.kind === "quota_reached" && repo.models.continuation(item.taskId)?.pauseId === item.id)
    .map((item) => item.taskId));
  const orphanRuns = repo.getRunningTaskRuns();
  for (const run of orphanRuns) {
    let isUnknown = false;
    if (run.pid && isProcessAlive(run.pid)) {
      const isOurs = await isRunProcess(repo, run, run.pid);
      if (isOurs) await killProcessTree(run.pid, 500);
      isUnknown = isOurs === null;
    }
    repo.runInTransaction(() => {
      repo.finishTaskRun(run.id, "reconciled", null);
      repo.updateTaskStatus(run.taskId, quotaPausedTaskIds.has(run.taskId) ? "needs_approval" : "failed");
      repo.appendEvent({
        taskId: run.taskId,
        runId: run.id,
        type: "run.reconciled",
        payload: { reason: "daemon_restarted_while_running", previousPid: run.pid },
        logOffset: null
      });
      if (isUnknown) {
        repo.appendEvent({ taskId: run.taskId, runId: run.id, type: "task.warning", logOffset: null, payload: {
          summary: `The agent of an interrupted run may still be running: process ${run.pid} exists, but it could not be confirmed that it ` +
            "belongs to this run, so it was not ended. Check it and end it yourself if it does." } });
      }
    });
  }

  // Nothing drains the merge queue after a restart: hand its tasks back, the user enqueues them again.
  for (const task of repo.listTasks().filter((t) => t.mergeQueuedAt)) {
    const interrupted = task.status === "verifying";
    repo.runInTransaction(() => {
      repo.setMergeQueuedAt(task.id, null);
      if (interrupted) repo.updateTaskStatus(task.id, "ready_to_merge");
      repo.appendEvent({ taskId: task.id, runId: null, type: "run.reconciled", payload: { reason: "daemon_restarted_while_merging" }, logOffset: null });
    });
    // Best effort: usually no merge is in progress. An agent's finished resolution is kept.
    if (interrupted && task.worktreePath) {
      await worktreeManager.abortUnresolvedMerge(task.worktreePath).catch(() => {});
      const files = await worktreeManager.listUncommitted(task.worktreePath).catch(() => []);
      if (files.length > 0) {
        repo.appendEvent({ taskId: task.id, runId: null, type: "task.warning", logOffset: null, payload: {
          summary: "The daemon ended while the merge was tested. These uncommitted files may be left over from the tests, and the next merge " +
            `may commit them. Before that, delete or restore those that do not belong to the task, in ${task.worktreePath}:\n${listFiles(files)}` } });
      }
    }
  }

  // The scheduler can recover a never-started task with its launch options. A partial worktree can have bootstrap changes.
  const stuckTasks = repo.listTasks().filter((t) => {
    if (quotaPausedTaskIds.has(t.id)) return t.status !== "needs_approval";
    if (t.status !== "queued") return t.status === "running" || t.status === "verifying";
    return t.runCount !== 0 || t.worktreePath !== null || (t.specArtifactId === null && !repo.models.queuedStart(t.id));
  });
  for (const task of stuckTasks) {
    repo.runInTransaction(() => {
      const quotaPaused = quotaPausedTaskIds.has(task.id);
      repo.updateTaskStatus(task.id, quotaPaused ? "needs_approval" : "failed");
      if (!quotaPaused) repo.models.setQueuedStart(task.id, null);
      repo.appendEvent({
        taskId: task.id,
        runId: null,
        type: "run.reconciled",
        payload: { reason: "daemon_restarted_without_active_run" },
        logOffset: null
      });
    });
  }

  for (const ws of repo.listWorkspaces()) {
    for (const session of repo.listChatSessions(ws.id)) {
      if (session.status !== "running" && session.status !== "awaiting_model") continue;
      const pending = repo.models.pendingTurn(session.id);
      const cleared = pending && await clearInterruptedAttempt(pending.attemptPid, pending.attemptStartedAt);
      repo.runInTransaction(() => {
        if (cleared) repo.models.setPendingTurn(session.id, { ...pending, attemptPid: undefined, attemptStartedAt: undefined });
        if (session.status === "running") repo.updateChatSession(session.id, { status: pending ? "awaiting_model" : "idle" });
      });
    }
    for (const spec of repo.listSpecArtifacts(ws.id)) {
      const { payload } = spec;
      if (payload.status !== "running" && payload.status !== "awaiting_model") continue;
      const { attemptPid, attemptStartedAt, ...withoutAttempt } = payload;
      const cleared = await clearInterruptedAttempt(attemptPid, attemptStartedAt);
      const updated = cleared ? withoutAttempt : payload;
      if (payload.status === "running") {
        repo.updateArtifactPayload(spec.id, payload.pauseId && payload.pausedPass
          ? { ...updated, status: "awaiting_model" }
          : { ...updated, status: "failed", error: "daemon restarted" });
      } else if (cleared) {
        repo.updateArtifactPayload(spec.id, updated);
      }
    }
  }
  if (dataDir) removeLeftoverCliConfigs(path.join(dataDir, "runs"));

  for (const ws of repo.listWorkspaces()) {
    try {
      await worktreeManager.pruneWorktrees(ws.rootPath);
    } catch {
      // Workspace path may have been moved or deleted externally
    }
  }
  return orphanRuns.length + stuckTasks.length;
}

// A crash skips the per-run cleanup, and these files can hold a daemon token.
function removeLeftoverCliConfigs(runsDir: string): void {
  if (!fs.existsSync(runsDir)) return;
  for (const name of fs.readdirSync(runsDir)) {
    if (!name.endsWith("-mcp.json") && !name.endsWith("-settings.json") && !name.endsWith("-guard.json")) continue;
    try {
      fs.unlinkSync(path.join(runsDir, name));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[acp-daemon] temp config cleanup failed:", err);
    }
  }
}
