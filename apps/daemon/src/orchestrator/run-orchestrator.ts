import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  TASK_PROFILES,
  type AcpProjectConfig,
  type AdapterContract,
  type DiffComment,
  type DryRunPreview,
  type ErrorRules,
  type EventType,
  type ProviderMembershipConfig,
  type Task,
  type TaskProfileId,
  type TaskRun,
  type Workspace,
  type WsServerMessage
} from "@acp/shared";
import { buildCliSettingsPayload, getAdapter } from "@acp/adapters";
import {
  killProcessTree,
  loadAcpConfig,
  spawnProcess,
  WorktreeBootstrapManager,
  type WorktreeManager
} from "@acp/core";
import type { DaemonRepository } from "../db/repository.js";
import { JsonlLogWriter } from "../storage/jsonl-logger.js";
import { buildCleanHandoffPrompt } from "./clean-handoff.js";
import { buildDiffCommentPrompt } from "./diff-comment-prompt.js";
import type { ProviderPool } from "./provider-pool.js";

const MAX_RECENT_LINES = 25;
const MAX_RECENT_ERROR_LINES = 10;
const DEFAULT_ADAPTER_ID = "codex-cli";

export interface RunOrchestratorDeps {
  repo: DaemonRepository;
  worktreeManager: WorktreeManager;
  dataDir: string;
  providerPool?: ProviderPool;
  getErrorRules?: () => ErrorRules;
  getMaxHandoffs?: () => number;
  resolveAdapter?: (id: string) => AdapterContract;
  onBroadcast?: (msg: WsServerMessage) => void;
}

export interface StartTaskOptions {
  profile?: TaskProfileId;
  membershipId?: string;
  provider?: string;
}

interface RunContext {
  taskId: string;
  rawPrompt: string;
  profile: TaskProfileId;
  workspace: Workspace;
  worktreePath: string;
  branchName: string;
  adapter: AdapterContract;
  membership: ProviderMembershipConfig | null;
  attemptHandoffs: number;
  triedMemberships: Set<string>;
  steering: string[];
  acpConfig: AcpProjectConfig | null;
  deniedAbsPaths: string[];
  diffCommentId: string | null;
}

interface LaunchRequest {
  promptText: string;
  resumeSessionId?: string | null;
  handoffFromRunId?: string;
  isInitial?: boolean;
}

interface ActiveRun {
  runId: string;
  pid: number;
  stopMode: "none" | "user" | "steer";
  closedPromise: Promise<void>;
  externalSessionId: string | null;
  recentLines: string[];
  recentErrorLines: string[];
  context: RunContext;
}

function pushBounded(buffer: string[], line: string, max: number): void {
  buffer.push(line);
  if (buffer.length > max) buffer.shift();
}

const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

// A missing cwd or log directory also raises ENOENT; only a spawn failure inside an existing worktree means a missing CLI.
function isMissingBinary(err: unknown, worktreePath: string): boolean {
  const { code, syscall } = err as NodeJS.ErrnoException;
  return code === "ENOENT" && Boolean(syscall?.startsWith("spawn")) && fs.existsSync(worktreePath);
}

// Command approval is bound to the last synced .acp.yaml command snapshot so git pull changes need re-sync.
function commandsApproved(workspace: Workspace, liveConfig: AcpProjectConfig | null): boolean {
  if (workspace.allowBootstrapCommands !== true || !liveConfig || !workspace.acpConfig) return false;
  return (
    JSON.stringify(liveConfig.bootstrap.prepareCommands) === JSON.stringify(workspace.acpConfig.bootstrap.prepareCommands) &&
    JSON.stringify(liveConfig.bootstrap.cleanupCommands) === JSON.stringify(workspace.acpConfig.bootstrap.cleanupCommands)
  );
}

export class RunOrchestrator {
  private readonly activeByTask = new Map<string, ActiveRun>();
  private readonly transitioning = new Set<string>();
  private readonly transitions = new Map<string, Promise<unknown>>();
  private readonly stopRequested = new Set<string>();
  private readonly bootstrapManager = new WorktreeBootstrapManager();
  private readonly resolveAdapter: (id: string) => AdapterContract;
  private broadcast: (msg: WsServerMessage) => void;

  constructor(private readonly deps: RunOrchestratorDeps) {
    this.resolveAdapter = deps.resolveAdapter ?? getAdapter;
    this.broadcast = deps.onBroadcast ?? (() => {});
  }

  setBroadcaster(fn: (msg: WsServerMessage) => void): void {
    this.broadcast = fn;
  }

  async previewDryRun(workspace: Workspace, input: StartTaskOptions = {}): Promise<DryRunPreview> {
    const pool = this.deps.providerPool;
    const membership = pool?.selectMembership({ preferredId: input.membershipId, adapterFilter: input.provider }) ?? null;
    const adapterId = membership?.adapter ?? (pool ? null : (input.provider ?? DEFAULT_ADAPTER_ID));
    const capabilities = adapterId ? this.resolveAdapter(adapterId).capabilities : null;
    const dirtyRepo = await this.deps.worktreeManager.isDirty(workspace.rootPath);

    const warnings: string[] = [];
    if (dirtyRepo) warnings.push("Repository has uncommitted changes; commit or stash before starting.");
    if (pool && !membership) warnings.push("No healthy provider membership is available.");
    if (input.membershipId && membership && membership.id !== input.membershipId) {
      warnings.push(`Requested membership ${input.membershipId} is unavailable; ${membership.id} will be used.`);
    }
    if (capabilities && !capabilities.supportsMidFlightSteering) {
      warnings.push(
        capabilities.supportsSessionResume
          ? "Steering stops the run and resumes the session."
          : "Steering stops the run and starts a Clean Handoff."
      );
    }
    if (adapterId === "codex-cli" && fs.existsSync(path.join(workspace.rootPath, ".env"))) {
      warnings.push(
        "codex-cli does not support CLI --settings file deny rules; worktree isolation still avoids copying .env."
      );
    }

    return {
      workspaceId: workspace.id,
      profile: input.profile ?? "quick_fix",
      selectedMembershipId: membership?.id ?? null,
      adapter: adapterId,
      fallbackOrder: pool?.getFallbackOrder(membership?.id ?? null) ?? [],
      branchName: "acp/<task-id>",
      dirtyRepo,
      capabilities,
      warnings
    };
  }

  async startTask(
    workspace: Workspace,
    prompt: string,
    opts?: string | StartTaskOptions
  ): Promise<{ task: Task; run: TaskRun }> {
    const options: StartTaskOptions = typeof opts === "string" ? { provider: opts } : (opts ?? {});
    const profile = options.profile ?? "quick_fix";
    const pool = this.deps.providerPool;

    let membership: ProviderMembershipConfig | null = null;
    if (pool) {
      membership = pool.selectMembership({ preferredId: options.membershipId, adapterFilter: options.provider });
      if (!membership) throw new Error("No eligible provider membership is available");
      if (options.membershipId && membership.id !== options.membershipId) {
        throw new Error(`Requested membership ${options.membershipId} is unavailable`);
      }
    }
    const adapter = this.resolveAdapter(membership?.adapter ?? options.provider ?? DEFAULT_ADAPTER_ID);
    // Reserve the slot before any await so concurrent starts cannot exceed the limit.
    if (membership) pool!.acquireSlot(membership.id);

    let context: RunContext;
    try {
      context = await this.prepareWorktree(workspace, prompt, profile, adapter, membership);
    } catch (err: unknown) {
      if (membership) pool!.releaseSlot(membership.id);
      throw err;
    }

    for (;;) {
      try {
        const run = await this.launchRun(context, {
          promptText: TASK_PROFILES[profile].promptPrefix + prompt,
          isInitial: true
        });
        return { task: this.deps.repo.getTask(context.taskId)!, run };
      } catch (err: unknown) {
        const next = this.nextAfterMissingBinary(context, err, options.provider);
        if (!next) {
          this.setTaskStatus(context.taskId, "failed");
          await this.rollbackWorktree(context.taskId, context);
          throw err;
        }
        context = next;
      }
    }
  }

  async runDiffCommentFix(taskId: string, commentId: string): Promise<{ run: TaskRun; comment: DiffComment }> {
    if (this.transitioning.has(taskId) || this.activeByTask.has(taskId)) {
      throw new Error(`Task ${taskId} is busy`);
    }
    const task = this.deps.repo.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} not found`);
    // startTask is still bootstrapping while the task is queued or running without an active process.
    if (task.status === "queued" || task.status === "running") throw new Error(`Task ${taskId} is busy`);
    const comment = this.deps.repo.getDiffComment(commentId);
    if (!comment || comment.taskId !== taskId) throw new Error(`Comment ${commentId} not found`);
    const { worktreePath, branchName } = task;
    // Checked before provider selection: spawning in a missing cwd raises ENOENT and would blame the provider.
    if (!worktreePath || !fs.existsSync(worktreePath)) throw new Error("Task worktree directory does not exist");
    const workspace = this.deps.repo.getWorkspace(task.workspaceId);
    if (!workspace) throw new Error(`Workspace ${task.workspaceId} not found`);

    return this.withTransition(taskId, async () => {
      const acpConfig = loadAcpConfig(workspace.rootPath);
      const deniedAbsPaths = this.bootstrapManager.collectDeniedAbsPaths(workspace.rootPath, worktreePath, acpConfig);
      const lastRun = this.deps.repo.listTaskRuns(taskId).at(-1);
      const pool = this.deps.providerPool;
      const membership = pool?.selectMembership({ preferredId: lastRun?.membershipId ?? undefined }) ?? null;
      if (pool && !membership) throw new Error("No eligible provider membership is available");
      const adapter = this.resolveAdapter(membership?.adapter ?? lastRun?.provider ?? DEFAULT_ADAPTER_ID);
      const resumeSessionId =
        adapter.capabilities.supportsSessionResume &&
        lastRun?.provider === adapter.id &&
        lastRun.membershipId === (membership?.id ?? null)
          ? lastRun.externalSessionId
          : null;
      const promptText = buildDiffCommentPrompt(comment, task.prompt);
      const context: RunContext = {
        taskId,
        // Carries the comment into failover and steering handoff prompts.
        rawPrompt: promptText,
        // A fix run edits files, so a read-only profile constraint must not follow it.
        profile: "quick_fix",
        workspace,
        worktreePath,
        branchName: branchName ?? "",
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths,
        diffCommentId: comment.id
      };

      if (membership) pool!.acquireSlot(membership.id);
      try {
        const run = await this.launchRun(context, { promptText, resumeSessionId });
        this.emitEvent(taskId, run.id, "diff.commented", {
          summary: `${comment.filePath}:${comment.startLine}-${comment.endLine}`,
          commentId: comment.id
        });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { run, comment: this.deps.repo.getDiffComment(comment.id)! };
      } catch (err: unknown) {
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  async steerTask(taskId: string, instruction: string): Promise<{ runId: string }> {
    if (this.transitioning.has(taskId)) throw new Error(`Task ${taskId} is already in transition`);
    const active = this.activeByTask.get(taskId);
    if (!active) throw new Error(`Task ${taskId} has no active run to steer`);

    return this.withTransition(taskId, async () => {
      active.stopMode = "steer";
      try {
        await killProcessTree(active.pid, 600);
      } catch (err: unknown) {
        active.stopMode = "none";
        throw err;
      }
      await active.closedPromise;
      if (this.stopRequested.has(taskId)) {
        this.setTaskStatus(taskId, "failed");
        throw new Error(`Task ${taskId} was stopped during steering`);
      }

      const context: RunContext = { ...active.context, steering: [...active.context.steering, instruction] };
      // Reserve before the next await so another task cannot take the slot while the diff is collected.
      let slotOwnedHere = false;
      try {
        if (context.membership) {
          this.deps.providerPool!.acquireSlot(context.membership.id);
          slotOwnedHere = true;
        }
        this.emitEvent(taskId, active.runId, "run.steered", { summary: instruction });
        const resumeSessionId = context.adapter.capabilities.supportsSessionResume ? active.externalSessionId : null;
        const promptText = resumeSessionId
          ? instruction
          : await this.handoffPrompt(context, active.recentLines, "User steering");

        slotOwnedHere = false;
        const run = await this.launchRun(context, { promptText, resumeSessionId });
        if (this.stopRequested.has(taskId)) await this.killActive(taskId);
        return { runId: run.id };
      } catch (err: unknown) {
        // No continuation exists, so this is a real terminal failure rather than a transition.
        if (slotOwnedHere) this.deps.providerPool!.releaseSlot(context.membership!.id);
        this.setTaskStatus(taskId, "failed");
        throw err;
      }
    });
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (this.transitioning.has(taskId)) {
      this.stopRequested.add(taskId);
      await this.transitions.get(taskId)?.catch(() => {});
      return this.activeByTask.has(taskId) ? this.killActive(taskId) : true;
    }
    return this.killActive(taskId);
  }

  async stopAll(): Promise<void> {
    const ids = new Set([...this.activeByTask.keys(), ...this.transitioning]);
    await Promise.all(Array.from(ids, (id) => this.stopTask(id)));
  }

  private async killActive(taskId: string): Promise<boolean> {
    const active = this.activeByTask.get(taskId);
    if (!active) return false;
    active.stopMode = "user";
    await killProcessTree(active.pid, 600);
    await active.closedPromise;
    return true;
  }

  private withTransition<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    this.transitioning.add(taskId);
    const transition = fn().finally(() => {
      this.transitioning.delete(taskId);
      this.transitions.delete(taskId);
      this.stopRequested.delete(taskId);
    });
    this.transitions.set(taskId, transition);
    return transition;
  }

  private async prepareWorktree(
    workspace: Workspace,
    prompt: string,
    profile: TaskProfileId,
    adapter: AdapterContract,
    membership: ProviderMembershipConfig | null
  ): Promise<RunContext> {
    const task = this.deps.repo.createTask({ workspaceId: workspace.id, prompt, profile });
    let created: { worktreePath: string; branchName: string; acpConfig: AcpProjectConfig | null } | null = null;
    try {
      const { worktreePath, branchName } = await this.deps.worktreeManager.createWorktree({
        repoPath: workspace.rootPath,
        baseBranch: workspace.mainBranch,
        taskId: task.id,
        worktreeRoot: path.join(this.deps.dataDir, "worktrees", workspace.id)
      });
      this.deps.repo.setTaskWorktree(task.id, worktreePath, branchName);
      created = { worktreePath, branchName, acpConfig: null };
      const acpConfig = loadAcpConfig(workspace.rootPath);
      created.acpConfig = acpConfig;
      const boot = await this.bootstrapManager.apply({
        repoPath: workspace.rootPath,
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig)
      });
      return {
        taskId: task.id,
        rawPrompt: prompt,
        profile,
        workspace,
        worktreePath,
        branchName,
        adapter,
        membership,
        attemptHandoffs: 0,
        triedMemberships: new Set(membership ? [membership.id] : []),
        steering: [],
        acpConfig,
        deniedAbsPaths: boot.deniedAbsPaths,
        diffCommentId: null
      };
    } catch (err: unknown) {
      const error = toError(err);
      this.emitEvent(task.id, null, "run.error", { message: error.message, code: "WORKTREE_ERROR" });
      this.setTaskStatus(task.id, "failed");
      if (created) await this.rollbackWorktree(task.id, { ...created, workspace });
      throw error;
    }
  }

  /** Links are removed before the worktree so removal can never follow one into the parent repo. */
  private async rollbackWorktree(
    taskId: string,
    target: Pick<RunContext, "workspace" | "worktreePath" | "branchName" | "acpConfig">
  ): Promise<void> {
    const { workspace, worktreePath, branchName, acpConfig } = target;
    try {
      await this.bootstrapManager.cleanup({
        worktreePath,
        config: acpConfig,
        allowCommands: commandsApproved(workspace, acpConfig)
      });
      await this.deps.worktreeManager.removeWorktree(workspace.rootPath, worktreePath, branchName);
      this.deps.repo.clearTaskWorktree(taskId);
    } catch (err: unknown) {
      console.error("[acp-daemon] worktree rollback failed:", err);
    }
  }

  /** Reserves the next membership when a launch failed because its CLI is missing. */
  private nextAfterMissingBinary(context: RunContext, err: unknown, adapterFilter?: string): RunContext | null {
    const pool = this.deps.providerPool;
    if (!pool || !context.membership || !isMissingBinary(err, context.worktreePath)) return null;
    if (context.attemptHandoffs >= (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) return null;
    const next = pool.selectMembership({ adapterFilter, excludeIds: context.triedMemberships });
    if (!next) return null;
    const switched = this.switchMembership(context, next);
    pool.acquireSlot(next.id);
    return switched;
  }

  private switchMembership(context: RunContext, next: ProviderMembershipConfig): RunContext {
    return {
      ...context,
      adapter: this.resolveAdapter(next.adapter),
      membership: next,
      attemptHandoffs: context.attemptHandoffs + 1,
      triedMemberships: new Set([...context.triedMemberships, next.id])
    };
  }

  /** The caller acquires the membership slot; this method releases it on every exit path. */
  private async launchRun(context: RunContext, request: LaunchRequest): Promise<TaskRun> {
    const { taskId, adapter, membership, worktreePath, branchName, workspace } = context;
    const releaseSlot = () => {
      if (membership) this.deps.providerPool!.releaseSlot(membership.id);
    };

    const { updatedTask, tempRun } = this.deps.repo.runInTransaction(() => {
      const r = this.deps.repo.createTaskRun({
        taskId,
        provider: adapter.id,
        pid: null,
        logPath: path.join(this.deps.dataDir, "runs", `${taskId}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.jsonl`),
        membershipId: membership?.id ?? null,
        handoffFromRunId: request.handoffFromRunId ?? null
      });
      const t = this.deps.repo.updateTaskStatus(taskId, "running")!;
      return { updatedTask: t, tempRun: r };
    });

    if (context.diffCommentId) {
      const comment = this.deps.repo.setDiffCommentRun(context.diffCommentId, tempRun.id);
      if (comment) this.broadcast({ kind: "diff.comment.updated", comment });
    }

    let settingsFile: string | undefined;
    const removeSettingsFile = () => {
      if (!settingsFile) return;
      try {
        fs.unlinkSync(settingsFile);
      } catch {
        // Already gone
      }
    };

    let writer: JsonlLogWriter | null = null;
    let settled = false;
    let resolveClosed: () => void = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const failRun = async (err: Error) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(taskId);
      try {
        writer?.close();
      } catch {
        // Ignore double close
      }
      releaseSlot();
      removeSettingsFile();
      const code = (err as NodeJS.ErrnoException).code ?? "SPAWN_ERROR";
      if (membership && this.deps.providerPool && isMissingBinary(err, worktreePath)) {
        this.deps.providerPool.markUnavailable(membership.id, err.message);
      }
      this.deps.repo.finishTaskRun(tempRun.id, "failed", null);
      this.emitEvent(taskId, tempRun.id, "run.error", { message: err.message, code });
      resolveClosed();
    };

    let cmd;
    let child;
    try {
      writer = new JsonlLogWriter(tempRun.logPath);
      const settings = buildCliSettingsPayload(adapter.id, context.deniedAbsPaths);
      if (settings) {
        settingsFile = path.join(this.deps.dataDir, "runs", `${tempRun.id}-settings.json`);
        fs.writeFileSync(settingsFile, JSON.stringify(settings), "utf8");
      }
      cmd =
        request.resumeSessionId && adapter.capabilities.supportsSessionResume
          ? adapter.buildResumeCommand({
              cwd: worktreePath,
              sessionId: request.resumeSessionId,
              prompt: request.promptText,
              settingsFile
            })
          : adapter.buildCommand({ cwd: worktreePath, prompt: request.promptText, settingsFile });
      const childEnv = { ...process.env };
      delete childEnv.CLAUDECODE;
      const command = membership && cmd.command === adapter.binary ? membership.binary : cmd.command;
      child = spawnProcess(command, cmd.args, { cwd: cmd.cwd, env: childEnv });
    } catch (err: unknown) {
      const error = toError(err);
      await failRun(error);
      throw error;
    }
    const log = writer;

    // Keep the error listener installed across the spawn handshake.
    let spawnError: Error | null = null;
    let ready = false;
    const spawned = await new Promise<boolean>((resolve) => {
      child.on("error", (err: Error) => {
        spawnError = err;
        if (!ready) {
          resolve(false);
        } else {
          void (async () => {
            if (settled) return;
            await failRun(err);
            this.setTaskStatus(taskId, "failed");
            if (request.isInitial) await this.rollbackWorktree(taskId, context);
          })().catch((rollbackError: unknown) => {
            console.error("[acp-daemon] run rollback failed:", rollbackError);
          });
        }
      });
      child.once("spawn", () => resolve(true));
    });

    if (!spawned || spawnError || !child.pid) {
      const error = spawnError ?? new Error(`Failed to spawn adapter binary: ${cmd.command}`);
      await failRun(error);
      throw error;
    }

    ready = true;

    this.deps.repo.updateTaskRunPid(tempRun.id, child.pid);
    const run: TaskRun = { ...tempRun, pid: child.pid };
    const active: ActiveRun = {
      runId: run.id,
      pid: child.pid,
      stopMode: "none",
      closedPromise,
      externalSessionId: null,
      recentLines: [],
      recentErrorLines: [],
      context
    };
    this.activeByTask.set(taskId, active);

    this.broadcast({ kind: "task.updated", task: updatedTask });
    this.emitEvent(taskId, run.id, "run.started", { provider: adapter.id, pid: child.pid, branchName }, 0);

    const wireStream = (stream: "stdout" | "stderr", readable: NodeJS.ReadableStream | null) => {
      if (!readable) return;
      const rl = readline.createInterface({ input: readable });
      rl.on("line", (line) => {
        if (settled) return;
        const { offset } = log.append({ ts: new Date().toISOString(), stream, line });
        this.broadcast({ kind: "run.chunk", taskId, runId: run.id, stream, line, offset });
        const parsed = adapter.parseLine(line, stream);
        if (parsed.externalSessionId && !active.externalSessionId) {
          active.externalSessionId = parsed.externalSessionId;
          this.deps.repo.updateTaskRunSession(run.id, parsed.externalSessionId);
        }
        pushBounded(active.recentLines, line, MAX_RECENT_LINES);
        if (parsed.type === "run.error") {
          pushBounded(active.recentErrorLines, parsed.summary, MAX_RECENT_ERROR_LINES);
        } else if (stream === "stderr") {
          pushBounded(active.recentErrorLines, line, MAX_RECENT_ERROR_LINES);
        }
        if (!parsed.highSignal) return;
        this.emitEvent(taskId, run.id, parsed.type, { summary: parsed.summary, stream }, offset);
      });
    };

    wireStream("stdout", child.stdout);
    wireStream("stderr", child.stderr);

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      this.activeByTask.delete(taskId);
      try {
        log.close();
      } catch {
        // Ignore double close
      }
      try {
        releaseSlot();
        removeSettingsFile();
        this.handleClose(active, code);
      } finally {
        resolveClosed();
      }
    });

    return run;
  }

  private handleClose(active: ActiveRun, code: number | null): void {
    const { runId, context, stopMode } = active;
    const { taskId, membership } = context;

    if (stopMode !== "none") {
      this.deps.repo.finishTaskRun(runId, "stopped", code);
      this.emitEvent(taskId, runId, "run.stopped", { exitCode: code });
      if (stopMode === "user") this.setTaskStatus(taskId, "failed");
      return;
    }

    if (code === 0) {
      this.deps.repo.finishTaskRun(runId, "completed", code);
      this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
      this.markCommentAddressed(context.diffCommentId ?? this.deps.repo.findDiffCommentByRunId(runId)?.id);
      this.setTaskStatus(taskId, "done");
      return;
    }

    const pool = this.deps.providerPool;
    let next: ProviderMembershipConfig | null = null;
    let failure: { errorClass: TaskRun["errorClass"]; summary: string } | undefined;
    if (pool && membership) {
      const rules = this.deps.getErrorRules?.() ?? pool.getErrorRules();
      const classified = context.adapter.classifyError(active.recentErrorLines.join("\n"), rules);
      failure = { errorClass: classified.errorClass, summary: classified.summary };
      if (classified.errorClass === "rate_limit") {
        pool.markCooldown(membership.id, classified.retryAfterSec, classified.summary);
        if (context.attemptHandoffs < (this.deps.getMaxHandoffs?.() ?? pool.getMaxHandoffs())) {
          next = pool.selectMembership({ excludeIds: context.triedMemberships });
        }
      }
    }

    this.deps.repo.finishTaskRun(runId, "failed", code, failure);
    this.emitEvent(taskId, runId, "run.exited", { exitCode: code });
    if (!next) {
      this.setTaskStatus(taskId, "failed");
      return;
    }

    pool!.acquireSlot(next.id);
    void this.withTransition(taskId, () => this.handoff(active, next)).catch((err: unknown) => {
      console.error("[acp-daemon] clean handoff failed:", err);
    });
  }

  private async handoff(from: ActiveRun, next: ProviderMembershipConfig): Promise<void> {
    // Yield so the transition is fully registered before listeners can react to run.handoff.
    await null;
    const { taskId, membership } = from.context;
    const announce = (toId: string) =>
      this.emitEvent(taskId, from.runId, "run.handoff", {
        summary: `Rate limit: ${membership!.id} to ${toId}`,
        fromMembershipId: membership!.id,
        toMembershipId: toId
      });
    let reservedId: string | null = next.id;
    try {
      announce(next.id);
      let context = this.switchMembership(from.context, next);
      for (;;) {
        const promptText = await this.handoffPrompt(context, from.recentLines, `Rate limit on ${membership!.id}`);
        if (this.stopRequested.has(taskId)) {
          this.deps.providerPool!.releaseSlot(reservedId!);
          this.setTaskStatus(taskId, "failed");
          return;
        }
        reservedId = null;
        try {
          await this.launchRun(context, { promptText, handoffFromRunId: from.runId });
          break;
        } catch (err: unknown) {
          const fallback = this.nextAfterMissingBinary(context, err);
          if (!fallback) throw err;
          context = fallback;
          reservedId = fallback.membership!.id;
          announce(reservedId);
        }
      }
      if (this.stopRequested.has(taskId)) await this.killActive(taskId);
    } catch (err: unknown) {
      if (reservedId) this.deps.providerPool!.releaseSlot(reservedId);
      this.setTaskStatus(taskId, "failed");
      throw err;
    }
  }

  private markCommentAddressed(commentId: string | undefined): void {
    if (!commentId || this.deps.repo.getDiffComment(commentId)?.status !== "open") return;
    const comment = this.deps.repo.updateDiffCommentStatus(commentId, "addressed")!;
    this.broadcast({ kind: "diff.comment.updated", comment });
  }

  private async handoffPrompt(context: RunContext, recentLines: string[], reason: string): Promise<string> {
    let diff: string;
    try {
      diff = await this.deps.worktreeManager.getDiff(context.worktreePath);
    } catch {
      diff = "(diff unavailable; inspect the worktree directly)";
    }
    return buildCleanHandoffPrompt({
      originalPrompt: context.rawPrompt,
      diff,
      recentLines,
      reason,
      steeringInstruction: context.steering.join("\n") || undefined,
      constraints:
        context.profile === "cross_review"
          ? "Do not edit files. This task is a read-only cross-review."
          : undefined
    });
  }

  private setTaskStatus(taskId: string, status: Task["status"]): void {
    const task = this.deps.repo.updateTaskStatus(taskId, status)!;
    this.broadcast({ kind: "task.updated", task });
  }

  private emitEvent(
    taskId: string,
    runId: string | null,
    type: EventType,
    payload: Record<string, unknown>,
    logOffset: number | null = null
  ): void {
    const event = this.deps.repo.appendEvent({ taskId, runId, type, payload, logOffset });
    this.broadcast({ kind: "event", event });
  }
}
