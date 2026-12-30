import type { Artifact, DagNode, SpecPayload, Task, WsServerMessage } from "@acp/shared";
import type { WorktreeManager } from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import type { RunOrchestrator } from "./run-orchestrator.js";

export interface DagSchedulerDeps {
  repo: DaemonRepository;
  orchestrator: RunOrchestrator;
  worktreeManager: WorktreeManager;
  onBroadcast?: (msg: WsServerMessage) => void;
}

function taskPrompt(node: DagNode, payload: SpecPayload): string {
  const statements = new Map(payload.review!.assumptions.map((a) => [a.id, a.statement]));
  const section = (title: string, lines: string[]) =>
    lines.length ? `\n\n# ${title}\n${lines.map((line) => `- ${line}`).join("\n")}` : "";
  // The prompt is cut at the end when it is too long, so the spec comes after the user's answers.
  return `${node.prompt}\n\nDo only this task. Other tasks of this spec are handled separately; the spec below is context.` +
    section("Files", node.files) +
    section("Resolutions", Object.entries(payload.resolutions).map(([id, answer]) => `${statements.get(id) ?? id}: ${answer}`)) +
    `\n\n# Spec\n${payload.review!.finalSpec}` +
    section("Acceptance Criteria", payload.draft!.acceptanceCriteria);
}

export class DagScheduler {
  private readonly ticks = new Map<string, Promise<void>>();
  /** Ticks that have not begun yet. */
  private readonly waiting = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly deps: DagSchedulerDeps) {}

  materialize(spec: Artifact): Task[] {
    const { repo } = this.deps;
    let created = false;
    const { artifact, tasks } = repo.runInTransaction(() => {
      // Re-read: the caller's copy may predate an earlier materialize.
      const current = repo.getArtifact(spec.id);
      const payload = current?.payload as SpecPayload | undefined;
      if (!current || payload?.status !== "approved" || !payload.plan) throw new Error(`Spec ${spec.id} is not approved`);
      const { nodes } = payload.plan;
      const existing = Object.keys(payload.taskIds).length > 0;
      if (existing) return { artifact: current, tasks: nodes.map((node) => repo.getTask(payload.taskIds[node.key]!)!) };

      const ids = new Map(nodes.map((node) => [node.key, repo.createTask({
        workspaceId: current.workspaceId, prompt: taskPrompt(node, payload), profile: node.profile,
        chatSessionId: payload.chatSessionId, specArtifactId: current.id, issueNumber: payload.issueNumber,
        selection: payload.selectionState?.nextSelection ?? payload.selectionState?.selection
      }).id]));
      const tasks = nodes.map((node) => repo.updateTaskDependsOn(ids.get(node.key)!, node.dependsOn.map((key) => ids.get(key)!))!);
      created = true;
      return { artifact: repo.updateArtifactPayload(current.id, { ...payload, taskIds: Object.fromEntries(ids) })!, tasks };
    });
    if (created) {
      for (const task of tasks) this.deps.onBroadcast?.({ kind: "task.updated", task });
      this.deps.onBroadcast?.({ kind: "artifact.updated", artifact });
    }
    return tasks;
  }

  /** Ticks of one workspace run one after another, so none can start a task another is starting. Never rejects. */
  tick(workspaceId: string): Promise<void> {
    // One waiting tick sees everything a later one would; a long bootstrap must not pile them up.
    const waiting = this.waiting.get(workspaceId);
    if (waiting) return waiting;
    const next = (this.ticks.get(workspaceId) ?? Promise.resolve())
      .then(() => {
        this.waiting.delete(workspaceId);
        return this.startReady(workspaceId);
      })
      .catch((err: unknown) => console.error("[acp-daemon] DAG tick failed:", err));
    this.waiting.set(workspaceId, next);
    this.ticks.set(workspaceId, next);
    return next;
  }

  tickAll(): void {
    if (this.stopped) return;
    for (const workspace of this.deps.repo.listWorkspaces()) void this.tick(workspace.id);
  }

  /** Call before orchestrator.stopAll(): no further task is started once this is called. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.ticks.values());
  }

  // shortcut: starts are sequential, so one slow prepareCommands delays its siblings; parallelize if that hurts.
  private async startReady(workspaceId: string): Promise<void> {
    if (this.stopped) return;
    const { repo, orchestrator, worktreeManager } = this.deps;
    const workspace = repo.getWorkspace(workspaceId);
    if (!workspace) return;
    // What a person started goes before the tasks of a spec.
    const queued = [...orchestrator.waitingTasks(workspaceId),
      ...repo.listQueuedDagTasks().filter((task) => task.workspaceId === workspaceId).map(({ id }) => ({ id, options: {} }))];
    for (const { id, options } of queued) {
      // Re-read each time: an earlier start takes long enough for tasks to be stopped or parents to change.
      const ready = (taskId: string) => {
        const task = repo.getTask(taskId);
        return task?.status === "queued" && task.dependsOn.every((dep) => repo.getTask(dep)?.status === "done") ? task : null;
      };
      if (!ready(id)) continue;
      // createWorktree rejects a dirty repo, which would fail the task for good.
      const dirty = await worktreeManager.dirtyError(workspace.rootPath);
      if (this.stopped) return;
      if (dirty) {
        for (const waiting of queued) {
          if (ready(waiting.id)) orchestrator.recordStartFailure(waiting.id, dirty);
        }
        return;
      }
      const task = ready(id);
      if (!task) continue;
      try {
        await orchestrator.startTask(workspace, task.prompt, {
          ...options, taskId: task.id, profile: task.profile, chatSessionId: task.chatSessionId ?? undefined
        }, true);
      } catch (err: unknown) {
        const { code } = err as { code?: string };
        const { choiceUnavailable } = err as { choiceUnavailable?: boolean };
        if (!choiceUnavailable && !["NO_MEMBERSHIP", "REPO_DIRTY", "STOPPED", "UNLANDED"].includes(code ?? "")) console.error(`[acp-daemon] queued task ${task.id} failed to start:`, err);
      }
    }
  }
}
