import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { Event, EventType, Task, TaskRun, TaskRunStatus, TaskStatus, Workspace } from "@acp/shared";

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
  status: TaskStatus;
  worktree_path: string | null;
  branch_name: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskRunRow {
  id: string;
  task_id: string;
  provider: string;
  status: TaskRunStatus;
  pid: number | null;
  log_path: string;
  exit_code: number | null;
  started_at: string;
  ended_at: string | null;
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
  status: r.status,
  worktreePath: r.worktree_path,
  branchName: r.branch_name,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const mapRun = (r: TaskRunRow): TaskRun => ({
  id: r.id,
  taskId: r.task_id,
  provider: r.provider,
  status: r.status,
  pid: r.pid,
  logPath: r.log_path,
  exitCode: r.exit_code,
  startedAt: r.started_at,
  endedAt: r.ended_at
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

  createTask(input: { workspaceId: string; prompt: string }): Task {
    const now = new Date().toISOString();
    const id = `task_${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        "INSERT INTO tasks (id, workspace_id, prompt, status, worktree_path, branch_name, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)"
      )
      .run(id, input.workspaceId, input.prompt, "queued", now, now);
    return {
      id,
      workspaceId: input.workspaceId,
      prompt: input.prompt,
      status: "queued",
      worktreePath: null,
      branchName: null,
      createdAt: now,
      updatedAt: now
    };
  }

  listTasks(): Task[] {
    const rows = this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all() as TaskRow[];
    return rows.map(mapTask);
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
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

  createTaskRun(input: { taskId: string; provider: string; pid: number | null; logPath: string }): TaskRun {
    const startedAt = new Date().toISOString();
    const id = `run_${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        "INSERT INTO task_runs (id, task_id, provider, status, pid, log_path, exit_code, started_at, ended_at) VALUES (?, ?, ?, 'running', ?, ?, NULL, ?, NULL)"
      )
      .run(id, input.taskId, input.provider, input.pid, input.logPath, startedAt);
    return {
      id,
      taskId: input.taskId,
      provider: input.provider,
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

  finishTaskRun(runId: string, status: Exclude<TaskRunStatus, "running">, exitCode: number | null): void {
    const endedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE task_runs SET status = ?, exit_code = ?, ended_at = ? WHERE id = ?")
      .run(status, exitCode, endedAt, runId);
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
