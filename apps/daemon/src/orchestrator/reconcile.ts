import { isProcessAlive, killProcessTree, type WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";

export async function reconcileOnStartup(
  repo: DaemonRepository,
  worktreeManager: WorktreeManager
): Promise<number> {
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

  // Catch tasks stuck in running/queued/verifying after a crash.
  const stuckTasks = repo.listTasks().filter((t) => t.status === "running" || t.status === "queued" || t.status === "verifying");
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

  for (const ws of repo.listWorkspaces()) {
    try {
      await worktreeManager.pruneWorktrees(ws.rootPath);
    } catch {
      // Workspace path may have been moved or deleted externally
    }
  }
  return orphanRuns.length + stuckTasks.length;
}
