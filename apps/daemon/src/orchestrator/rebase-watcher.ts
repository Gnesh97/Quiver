import { checkBranchRebaseStatus, loadAcpConfig, type WorktreeBase, type WorktreeManager } from "@acp/core";
import type { BranchRebaseStatus, Task, Workspace, WsServerMessage } from "@acp/shared";
import type { DaemonRepository } from "../db/repository.js";
import { checkpointExclude, type Checkpoints } from "./checkpoints.js";
import { commitMessage, listFiles } from "./prepare-branch.js";
import type { RunOrchestrator } from "./run-orchestrator.js";

export interface RebaseWatcherDeps {
  repo: DaemonRepository;
  orchestrator: RunOrchestrator;
  worktreeManager: WorktreeManager;
  checkpoints: Checkpoints;
  onBroadcast: (msg: WsServerMessage) => void;
}

type WaitingTask = Task & { worktreePath: string };

const isWaiting = (task: Task | null): task is WaitingTask =>
  task?.status === "ready_to_merge" && Boolean(task.worktreePath) && !task.mergeQueuedAt;

const conflict = (message: string): Error => Object.assign(new Error(message), { code: "CONFLICT" });

export async function taskUpdateBase(task: Task, workspace: Workspace, worktrees: WorktreeManager): Promise<WorktreeBase> {
  const { rootPath, mainBranch } = workspace;
  return task.prHeadBranch ? { commit: await worktrees.fetchBranch(rootPath, mainBranch) } : mainBranch;
}

/** Tells which waiting tasks would conflict with the main branch, before anything is merged. Kept in memory only. */
export class RebaseWatcher {
  private readonly checked = new Map<string, { key: string; status: BranchRebaseStatus }>();
  private readonly reported = new Set<string>();
  private running: Promise<void> | null = null;
  private readonly fetchedAt = new Map<string, number>();
  private stopped = false;

  constructor(private readonly deps: RebaseWatcherDeps) {}

  /** Checks every waiting task whose branch or main branch moved. Calls do not overlap. */
  tick(): Promise<void> {
    this.running ??= this.checkAll().finally(() => { this.running = null; });
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  statuses(): Record<string, BranchRebaseStatus> {
    return Object.fromEntries([...this.checked].map(([id, { status }]) => [id, status]));
  }

  /** Merges the main branch into the task's branch. A conflict goes to the inbox, as when merging. */
  async updateFromMain(taskId: string): Promise<{ task: Task; result: "updated" | "conflict" }> {
    const { repo, orchestrator, worktreeManager } = this.deps;
    if (!repo.getTask(taskId)) throw Object.assign(new Error("Task not found"), { code: "NOT_FOUND" });
    if (orchestrator.isBusy(taskId)) throw conflict("The task is still working. Try again when it is done.");
    return orchestrator.runExclusive(taskId, async () => {
      const task = repo.getTask(taskId)!;
      if (!isWaiting(task)) throw conflict("Only a task that waits to be merged can be updated.");
      const workspace = repo.getWorkspace(task.workspaceId)!;
      const { rootPath, mainBranch } = workspace;
      const { worktreePath } = task;
      let merge;
      try {
        const base = await taskUpdateBase(task, workspace, worktreeManager);
        await worktreeManager.commitAll(worktreePath, commitMessage(task),
          checkpointExclude(rootPath, worktreePath, this.configs(task, rootPath)));
        merge = await worktreeManager.mergeBase(worktreePath, base);
      } catch (err: unknown) {
        throw conflict(`The task could not be updated. ${(err as Error).message}`);
      }
      this.forget(taskId);
      if (merge.ok) return { task, result: "updated" as const };
      const runId = repo.listTaskRuns(taskId).at(-1)?.id ?? null;
      orchestrator.openInbox(taskId, runId, "merge_conflict", "Update failed",
        `Merging ${mainBranch} conflicts in:\n${listFiles(merge.conflicts)}`, { conflict: true });
      return { task: repo.getTask(taskId)!, result: "conflict" as const };
    });
  }

  private configs(task: Task, rootPath: string) {
    return [this.deps.orchestrator.startConfig(task.workspaceId, task.id), loadAcpConfig(rootPath)];
  }

  private forget(taskId: string): void {
    if (this.checked.delete(taskId)) this.deps.onBroadcast({ kind: "rebase.status", taskId, status: null });
  }

  private async checkAll(): Promise<void> {
    const waiting = this.deps.repo.listTasks().filter(isWaiting);
    const ids = new Set(waiting.map((task) => task.id));
    for (const id of this.checked.keys()) if (!ids.has(id)) this.forget(id);
    for (const { id } of waiting) {
      if (this.stopped) return;
      try {
        await this.check(id);
        this.reported.delete(id);
      } catch (err: unknown) {
        // Once per task: a broken work folder would otherwise be reported twice a minute.
        if (!this.reported.has(id)) console.error(`[acp-daemon] could not check ${id} for conflicts:`, err);
        this.reported.add(id);
      }
    }
  }

  private async check(taskId: string): Promise<void> {
    const { repo, orchestrator, worktreeManager, checkpoints } = this.deps;
    const task = repo.getTask(taskId);
    if (!isWaiting(task)) return;
    const workspace = repo.getWorkspace(task.workspaceId)!;
    const { rootPath, mainBranch } = workspace;
    // An imported pull request is compared with GitHub's base, which only a fetch moves.
    if (task.prHeadBranch && Date.now() - (this.fetchedAt.get(rootPath) ?? 0) > 5 * 60_000) {
      this.fetchedAt.set(rootPath, Date.now());
      // Not awaited: a slow remote must not hold up shutdown. The next check sees what it brought.
      void worktreeManager.fetchBranch(rootPath, mainBranch).catch((err: unknown) =>
        console.error(`[acp-daemon] could not fetch ${mainBranch}:`, err));
    }
    const base = await worktreeManager.branchHead(rootPath, mainBranch, task.prHeadBranch ? "origin" : undefined);
    if (!base) {
      this.forget(taskId);
      return;
    }
    // updatedAt: another run changes the files without moving HEAD.
    const current = [base, await worktreeManager.headCommit(task.worktreePath), task.updatedAt].join(":");
    if (this.checked.get(taskId)?.key === current) return;

    await orchestrator.runInBackground(taskId, async () => {
      const task = repo.getTask(taskId);
      if (!isWaiting(task)) return;
      const commit = await checkpoints.probe(task, workspace, this.configs(task, rootPath));
      const status = await checkBranchRebaseStatus(rootPath, base, commit);
      const previous = this.checked.get(taskId)?.status;
      this.checked.set(taskId, { key: current, status });
      if (JSON.stringify(previous) !== JSON.stringify(status)) {
        this.deps.onBroadcast({ kind: "rebase.status", taskId, status });
      }
    });
  }
}
