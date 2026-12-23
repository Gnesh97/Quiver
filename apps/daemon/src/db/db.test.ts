import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite WAL connection & repository", () => {
  it("applies required pragmas, runs idempotent migration, and persists CRUD records", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));

    expect(String(db.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
    expect(Number(db.pragma("synchronous", { simple: true }))).toBe(1);
    expect(Number(db.pragma("foreign_keys", { simple: true }))).toBe(1);
    expect(Number(db.pragma("busy_timeout", { simple: true }))).toBe(5000);

    runMigrations(db);
    runMigrations(db); // idempotent second call
    expect(Number(db.pragma("user_version", { simple: true }))).toBe(1);

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name")
      .all("table", "sqlite_%");
    expect(tables).toEqual([
      { name: "events" },
      { name: "task_runs" },
      { name: "tasks" },
      { name: "workspaces" }
    ]);

    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir, mainBranch: "main" });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Hello" });
    const run = repo.createTaskRun({
      taskId: task.id,
      provider: "codex-cli",
      pid: 1234,
      logPath: "data/runs/r1.jsonl"
    });
    const ev = repo.appendEvent({
      taskId: task.id,
      runId: run.id,
      type: "run.started",
      payload: { pid: 1234 },
      logOffset: 0
    });

    expect(repo.getWorkspace(ws.id)).toEqual(ws);
    expect(repo.listWorkspaces()).toEqual([ws]);
    expect(repo.getTask(task.id)).toEqual(task);
    expect(repo.listTasks()).toEqual([task]);
    expect(repo.updateTaskStatus(task.id, "running")?.status).toBe("running");
    expect(repo.setTaskWorktree(task.id, dir, "task/demo")).toMatchObject({
      worktreePath: dir,
      branchName: "task/demo"
    });
    repo.clearTaskWorktree(task.id);
    expect(repo.getTask(task.id)).toMatchObject({ worktreePath: null, branchName: null });

    expect(repo.getTaskRun(run.id)).toEqual(run);
    expect(repo.listTaskRuns(task.id)).toEqual([run]);
    repo.updateTaskRunPid(run.id, 5678);
    expect(repo.getTaskRun(run.id)?.pid).toBe(5678);
    expect(repo.getRunningTaskRuns()).toHaveLength(1);
    expect(repo.listEventsByTask(task.id)).toEqual([ev]);

    expect(() => repo.runInTransaction(() => {
      repo.updateTaskStatus(task.id, "failed");
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(repo.getTask(task.id)?.status).toBe("running");
    expect(() => repo.createTask({ workspaceId: "missing", prompt: "Invalid parent" })).toThrow();

    repo.finishTaskRun(run.id, "completed", 0);
    expect(repo.getRunningTaskRuns()).toHaveLength(0);
    expect(repo.getTaskRun(run.id)).toMatchObject({ status: "completed", exitCode: 0 });
    runMigrations(db);
    expect(repo.getWorkspace(ws.id)).toEqual(ws);
    expect(repo.getWorkspace("missing")).toBeNull();
    expect(repo.getTask("missing")).toBeNull();
    expect(repo.getTaskRun("missing")).toBeNull();
    db.close();
  });
});
