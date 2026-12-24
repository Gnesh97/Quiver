import fs from "node:fs";
import path from "node:path";
import { isProcessAlive, killProcessTree, type WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";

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

  const orphanRuns = repo.getRunningTaskRuns();
  for (const run of orphanRuns) {
    if (run.pid && isProcessAlive(run.pid)) {
      await killProcessTree(run.pid, 500);
    }
    repo.runInTransaction(() => {
      repo.finishTaskRun(run.id, "reconciled", null);
      repo.updateTaskStatus(run.taskId, "failed");
      repo.appendEvent({
        taskId: run.taskId,
        runId: run.id,
        type: "run.reconciled",
        payload: { reason: "daemon_restarted_while_running", previousPid: run.pid },
        logOffset: null
      });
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
    if (interrupted && task.worktreePath) await worktreeManager.abortUnresolvedMerge(task.worktreePath).catch(() => {});
  }

  // Catch tasks stuck in running/queued/verifying after a crash. A never-run DAG task is only waiting for the scheduler.
  const stuckTasks = repo.listTasks().filter((t) =>
    t.status === "running" || t.status === "verifying" || (t.status === "queued" && !(t.specArtifactId && t.runCount === 0)));
  for (const task of stuckTasks) {
    repo.runInTransaction(() => {
      repo.updateTaskStatus(task.id, "failed");
      repo.appendEvent({
        taskId: task.id,
        runId: null,
        type: "run.reconciled",
        payload: { reason: "daemon_restarted_without_active_run" },
        logOffset: null
      });
    });
  }

  for (const session of repo.getRunningChatSessions()) {
    repo.updateChatSession(session.id, { status: "idle" });
  }
  for (const ws of repo.listWorkspaces()) {
    for (const spec of repo.listSpecArtifacts(ws.id)) {
      if (spec.payload.status !== "running") continue;
      repo.updateArtifactPayload(spec.id, { ...spec.payload, status: "failed", error: "daemon restarted" });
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
    if (!name.endsWith("-mcp.json") && !name.endsWith("-settings.json")) continue;
    try {
      fs.unlinkSync(path.join(runsDir, name));
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("[acp-daemon] temp config cleanup failed:", err);
    }
  }
}
