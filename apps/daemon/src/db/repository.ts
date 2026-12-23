import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type {
  ErrorClass,
  Event,
  EventType,
  ProviderHealthStatus,
  ProviderMembershipConfig,
  ProviderState,
  Task,
  TaskProfileId,
  TaskRun,
  TaskRunStatus,
  TaskStatus,
  Workspace
} from "@acp/shared";

interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  main_branch: string;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
  id: string;
  workspace_id: string;
  prompt: string;
  profile: TaskProfileId;
  status: TaskStatus;
  worktree_path: string | null;
  branch_name: string | null;
  run_count: number;
  handoff_count: number;
  created_at: string;
  updated_at: string;
}

interface TaskRunRow {
  id: string;
  task_id: string;
  provider: string;
  membership_id: string | null;
  external_session_id: string | null;
  handoff_from_run_id: string | null;
  error_class: ErrorClass | null;
  summary: string | null;
  status: TaskRunStatus;
  pid: number | null;
  log_path: string;
  exit_code: number | null;
  started_at: string;
  ended_at: string | null;
}

interface ProviderStateRow {
  membership_id: string;
  adapter: string;
  label: string;
  priority: number;
  enabled: number;
  health_status: ProviderHealthStatus;
  concurrency_limit: number;
  window_count: number;
  window_limit: number;
  window_started_at: string | null;
  cooldown_until: string | null;
  last_error: string | null;
  last_health_check_at: string | null;
  manual_reset_at: string | null;
}

interface EventRow {
  id: number;
  task_id: string;
  run_id: string | null;
  type: EventType;
  payload_json: string;
  log_offset: number | null;
  created_at: string;
}

const mapWorkspace = (r: WorkspaceRow): Workspace => ({
  id: r.id,
  name: r.name,
  rootPath: r.root_path,
  mainBranch: r.main_branch,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapTask = (r: TaskRow): Task => ({
  id: r.id,
  workspaceId: r.workspace_id,
  prompt: r.prompt,
  profile: r.profile,
  status: r.status,
  worktreePath: r.worktree_path,
  branchName: r.branch_name,
  runCount: r.run_count,
  handoffCount: r.handoff_count,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapRun = (r: TaskRunRow): TaskRun => ({
  id: r.id,
  taskId: r.task_id,
  provider: r.provider,
  membershipId: r.membership_id,
  externalSessionId: r.external_session_id,
  handoffFromRunId: r.handoff_from_run_id,
  errorClass: r.error_class,
  summary: r.summary,
  status: r.status,
  pid: r.pid,
  logPath: r.log_path,
  exitCode: r.exit_code,
  startedAt: r.started_at,
  endedAt: r.ended_at
});

const mapProviderState = (r: ProviderStateRow): ProviderState => ({
  membershipId: r.membership_id,
  adapter: r.adapter,
  label: r.label,
  priority: r.priority,
  enabled: Boolean(r.enabled),
  healthStatus: r.health_status,
  activeRuns: 0,
  concurrencyLimit: r.concurrency_limit,
  windowCount: r.window_count,
  windowLimit: r.window_limit,
  windowStartedAt: r.window_started_at,
  cooldownUntil: r.cooldown_until,
  lastError: r.last_error,
  lastHealthCheckAt: r.last_health_check_at,
  manualResetAt: r.manual_reset_at
});

const mapEvent = (r: EventRow): Event => ({
  id: r.id,
  taskId: r.task_id,
  runId: r.run_id,
  type: r.type,
  payload: JSON.parse(r.payload_json) as Record<string, unknown>,
  logOffset: r.log_offset,
  createdAt: r.created_at
});

export class DaemonRepository {
  constructor(private readonly db: Database.Database) {}

  createWorkspace(input: { name: string; rootPath: string; mainBranch?: string }): Workspace {
    const now = new Date().toISOString();
    const id = `ws_${crypto.randomUUID().slice(0, 8)}`;
    const mainBranch = input.mainBranch ?? "main";
    this.db
      .prepare(
        "INSERT INTO workspaces (id, name, root_path, main_branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, input.name, input.rootPath, mainBranch, now, now);
    return { id, name: input.name, rootPath: input.rootPath, mainBranch, createdAt: now, updatedAt: now };
  }

  listWorkspaces(): Workspace[] {
    const rows = this.db.prepare("SELECT * FROM workspaces ORDER BY created_at DESC").all() as WorkspaceRow[];
    return rows.map(mapWorkspace);
  }

  getWorkspace(id: string): Workspace | null {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
    return row ? mapWorkspace(row) : null;
  }

  createTask(input: { workspaceId: string; prompt: string; profile?: TaskProfileId }): Task {
    const now = new Date().toISOString();
    const id = `task_${crypto.randomUUID().slice(0, 8)}`;
    const profile = input.profile ?? "quick_fix";
    this.db
      .prepare(
        "INSERT INTO tasks (id, workspace_id, prompt, profile, status, worktree_path, branch_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)"
      )
      .run(id, input.workspaceId, input.prompt, profile, "queued", now, now);
    return {
      id,
      workspaceId: input.workspaceId,
      prompt: input.prompt,
      profile,
      status: "queued",
      worktreePath: null,
      branchName: null,
      runCount: 0,
      handoffCount: 0,
      createdAt: now,
      updatedAt: now
    };
  }

  listTasks(): Task[] {
    const rows = this.db.prepare(`
      SELECT t.*, COUNT(r.id) AS run_count,
        COALESCE(SUM(CASE WHEN r.handoff_from_run_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS handoff_count
      FROM tasks t LEFT JOIN task_runs r ON r.task_id = t.id
      GROUP BY t.id ORDER BY t.created_at DESC
    `).all() as TaskRow[];
    return rows.map(mapTask);
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare(`
      SELECT t.*, COUNT(r.id) AS run_count,
        COALESCE(SUM(CASE WHEN r.handoff_from_run_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS handoff_count
      FROM tasks t LEFT JOIN task_runs r ON r.task_id = t.id
      WHERE t.id = ? GROUP BY t.id
    `).get(id) as TaskRow | undefined;
    return row ? mapTask(row) : null;
  }

  updateTaskStatus(id: string, status: TaskStatus): Task | null {
    const now = new Date().toISOString();
    this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, now, id);
    return this.getTask(id);
  }

  setTaskWorktree(id: string, worktreePath: string, branchName: string): Task | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET worktree_path = ?, branch_name = ?, updated_at = ? WHERE id = ?")
      .run(worktreePath, branchName, now, id);
    return this.getTask(id);
  }

  clearTaskWorktree(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET worktree_path = NULL, branch_name = NULL, updated_at = ? WHERE id = ?")
      .run(now, id);
  }

  createTaskRun(input: {
    taskId: string;
    provider: string;
    pid: number | null;
    logPath: string;
    membershipId?: string | null;
    handoffFromRunId?: string | null;
  }): TaskRun {
    const startedAt = new Date().toISOString();
    const id = `run_${crypto.randomUUID().slice(0, 8)}`;
    const membershipId = input.membershipId ?? null;
    const handoffFromRunId = input.handoffFromRunId ?? null;
    this.db
      .prepare(
        `INSERT INTO task_runs (id, task_id, provider, membership_id, handoff_from_run_id, status, pid, log_path, exit_code, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, 'running', ?, ?, NULL, ?, NULL)`
      )
      .run(id, input.taskId, input.provider, membershipId, handoffFromRunId, input.pid, input.logPath, startedAt);
    return {
      id,
      taskId: input.taskId,
      provider: input.provider,
      membershipId,
      externalSessionId: null,
      handoffFromRunId,
      errorClass: null,
      summary: null,
      status: "running",
      pid: input.pid,
      logPath: input.logPath,
      exitCode: null,
      startedAt,
      endedAt: null
    };
  }

  updateTaskRunPid(runId: string, pid: number): void {
    this.db.prepare("UPDATE task_runs SET pid = ? WHERE id = ?").run(pid, runId);
  }

  updateTaskRunSession(runId: string, externalSessionId: string): void {
    this.db.prepare("UPDATE task_runs SET external_session_id = ? WHERE id = ?").run(externalSessionId, runId);
  }

  getTaskRun(runId: string): TaskRun | null {
    const row = this.db.prepare("SELECT * FROM task_runs WHERE id = ?").get(runId) as TaskRunRow | undefined;
    return row ? mapRun(row) : null;
  }

  listTaskRuns(taskId: string): TaskRun[] {
    const rows = this.db
      .prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at ASC")
      .all(taskId) as TaskRunRow[];
    return rows.map(mapRun);
  }

  getRunningTaskRuns(): TaskRun[] {
    const rows = this.db.prepare("SELECT * FROM task_runs WHERE status = 'running'").all() as TaskRunRow[];
    return rows.map(mapRun);
  }

  finishTaskRun(
    runId: string,
    status: Exclude<TaskRunStatus, "running">,
    exitCode: number | null,
    opts?: { errorClass?: ErrorClass | null; summary?: string | null }
  ): void {
    const endedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE task_runs SET status = ?, exit_code = ?, error_class = ?, summary = ?, ended_at = ? WHERE id = ?")
      .run(status, exitCode, opts?.errorClass ?? null, opts?.summary ?? null, endedAt, runId);
  }

  upsertProviderState(cfg: ProviderMembershipConfig): void {
    this.db.prepare(`
      INSERT INTO provider_state (membership_id, adapter, label, priority, enabled, concurrency_limit, window_limit)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(membership_id) DO UPDATE SET
        adapter = excluded.adapter,
        label = excluded.label,
        priority = excluded.priority,
        enabled = excluded.enabled,
        concurrency_limit = excluded.concurrency_limit,
        window_limit = excluded.window_limit
    `).run(cfg.id, cfg.adapter, cfg.label, cfg.priority, Number(cfg.enabled), cfg.concurrencyLimit, cfg.windowLimit);
  }

  listProviderStates(): ProviderState[] {
    const rows = this.db.prepare("SELECT * FROM provider_state ORDER BY priority ASC, membership_id ASC").all() as ProviderStateRow[];
    return rows.map(mapProviderState);
  }

  getProviderState(membershipId: string): ProviderState | null {
    const row = this.db.prepare("SELECT * FROM provider_state WHERE membership_id = ?").get(membershipId) as ProviderStateRow | undefined;
    return row ? mapProviderState(row) : null;
  }

  updateProviderHealth(membershipId: string, status: ProviderHealthStatus, lastError: string | null): void {
    this.db.prepare("UPDATE provider_state SET health_status = ?, last_error = ?, last_health_check_at = ? WHERE membership_id = ?")
      .run(status, lastError, new Date().toISOString(), membershipId);
  }

  markProviderCooldown(membershipId: string, cooldownUntilIso: string, lastError: string): void {
    this.db.prepare("UPDATE provider_state SET health_status = 'cooldown', cooldown_until = ?, last_error = ? WHERE membership_id = ?")
      .run(cooldownUntilIso, lastError, membershipId);
  }

  resetProviderCooldown(membershipId: string): void {
    this.db.prepare(`
      UPDATE provider_state SET cooldown_until = NULL, manual_reset_at = ?,
        health_status = CASE WHEN health_status = 'cooldown' THEN 'unknown' ELSE health_status END
      WHERE membership_id = ?
    `).run(new Date().toISOString(), membershipId);
  }

  incrementProviderWindow(membershipId: string, windowDurationSec: number): void {
    const now = new Date();
    const cutoff = new Date(now.getTime() - windowDurationSec * 1000).toISOString();
    this.db.prepare(`
      UPDATE provider_state SET
        window_count = CASE WHEN window_started_at IS NULL OR window_started_at <= ? THEN 1 ELSE window_count + 1 END,
        window_started_at = CASE WHEN window_started_at IS NULL OR window_started_at <= ? THEN ? ELSE window_started_at END
      WHERE membership_id = ?
    `).run(cutoff, cutoff, now.toISOString(), membershipId);
  }

  appendEvent(input: {
    taskId: string;
    runId: string | null;
    type: EventType;
    payload: Record<string, unknown>;
    logOffset: number | null;
  }): Event {
    const createdAt = new Date().toISOString();
    const res = this.db
      .prepare(
        "INSERT INTO events (task_id, run_id, type, payload_json, log_offset, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(input.taskId, input.runId, input.type, JSON.stringify(input.payload), input.logOffset, createdAt);
    return {
      id: Number(res.lastInsertRowid),
      taskId: input.taskId,
      runId: input.runId,
      type: input.type,
      payload: input.payload,
      logOffset: input.logOffset,
      createdAt
    };
  }

  listEventsByTask(taskId: string): Event[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as EventRow[];
    return rows.map(mapEvent);
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
