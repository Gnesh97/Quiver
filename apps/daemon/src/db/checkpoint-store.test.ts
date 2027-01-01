import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CheckpointStore, type Checkpoint } from "./checkpoint-store.js";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (databases.length > 0) databases.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function openTempDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-checkpoint-"));
  tmpDirs.push(dir);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  databases.push(db);
  return { dir, db };
}

function openStore() {
  const { dir, db } = openTempDatabase();
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
  const task = repo.createTask({ workspaceId: ws.id, prompt: "First" });
  const otherTask = repo.createTask({ workspaceId: ws.id, prompt: "Other" });
  return { db, repo, task, otherTask, store: new CheckpointStore(db) };
}

function input(taskId: string, overrides: Partial<Omit<Checkpoint, "createdAt">> = {}) {
  return {
    taskId, runId: null, parentId: null, commitSha: "c".repeat(40), treeSha: "d".repeat(40),
    eventId: null, logOffset: null, label: "Run finished", ...overrides
  };
}

describe("CheckpointStore", () => {
  it("migrates 001 to 007 and keeps existing tasks", () => {
    const { dir, db } = openTempDatabase();
    for (const file of ["001_init", "002_phase1a", "003_phase1b", "004_phase2", "005_phase3a", "006_phase3b"]) {
      db.exec(fs.readFileSync(new URL(`./migrations/${file}.sql`, import.meta.url), "utf8"));
    }
    db.pragma("user_version = 6");
    const now = "2026-12-24T06:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-old", "Old", dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-old", "ws-old", "Old task", "done", now, now);
    const before = db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old") as Record<string, unknown>;

    runMigrations(db);
    runMigrations(db);

    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old"))
      .toEqual({ ...(before as object), parent_checkpoint_id: null, issue_number: null, pr_number: null, pr_url: null, branch_pushed: 0,
        selection_state_json: null, continuation_json: null, dispatch_turn_id: null, dispatch_key: null, queued_start_json: null, permission_mode: "auto_edit", failure_json: null, ran_with_json: null, denied_json: null, pr_head_branch: null, pr_head_oid: null, pr_published_oid: null, archived_at: null, base_branch: "main" });
    expect(new CheckpointStore(db).listByTask("task-old")).toEqual([]);
  });

  it("deletes checkpoints with their task", () => {
    const { db, repo, task, otherTask, store } = openStore();
    const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "r.jsonl" });
    const first = store.insert(input(task.id, { id: "ckp_given", runId: run.id, eventId: 7, logOffset: 0 }));
    const second = store.insert(input(task.id, { parentId: first.id }));
    const other = store.insert(input(otherTask.id));
    expect(first).toEqual({
      ...input(task.id, { runId: run.id, eventId: 7, logOffset: 0 }), id: "ckp_given", createdAt: first.createdAt
    });
    expect(store.getById(first.id)).toEqual(first);
    expect(store.getById(second.id)).toEqual(second);
    expect(store.getById("missing")).toBeNull();

    db.prepare("DELETE FROM task_runs WHERE id = ?").run(run.id);
    expect(store.getById(first.id)?.runId).toBeNull();

    db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
    expect(store.listByTask(task.id)).toEqual([]);
    expect(store.countByTask(task.id)).toBe(0);
    expect(store.getById(second.id)).toBeNull();
    expect(store.listByTask(otherTask.id)).toEqual([other]);
  });

  it("returns the latest checkpoint of the task only", () => {
    const { task, otherTask, store } = openStore();
    expect(store.getLatestByTask(task.id)).toBeNull();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const inserted = ["ckp_c", "ckp_a", "ckp_b"].map((id) => store.insert(input(task.id, { id })));
    vi.setSystemTime(new Date("2026-12-24T06:00:01.000Z"));
    store.insert(input(otherTask.id));

    expect(store.getLatestByTask(task.id)).toEqual(inserted[2]);
    expect(store.listByTask(task.id)).toEqual(inserted);
  });

  it("keeps the newest maxCount", () => {
    const { task, otherTask, store } = openStore();
    const other = store.insert(input(otherTask.id));
    const inserted: Checkpoint[] = [];
    for (let i = 0; i < 53; i++) {
      inserted.push(store.insert(input(task.id, { parentId: inserted.at(-1)?.id ?? null })));
    }

    expect(store.deleteOldestBeyond(task.id)).toEqual(inserted.slice(0, 3));
    expect(store.countByTask(task.id)).toBe(50);
    expect(store.listByTask(task.id)).toEqual([{ ...inserted[3]!, parentId: null }, ...inserted.slice(4)]);
    expect(store.listByTask(otherTask.id)).toEqual([other]);
    expect(store.deleteOldestBeyond(task.id)).toEqual([]);
    expect(store.deleteOldestBeyond(task.id, 1)).toHaveLength(49);
    expect(store.listByTask(task.id)).toEqual([{ ...inserted[52]!, parentId: null }]);
  });
});
