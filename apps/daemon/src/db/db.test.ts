import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpProjectConfigSchema, type ProviderMembershipConfig } from "@acp/shared";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (databases.length > 0) databases.pop()!.close();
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
    databases.push(db);

    expect(String(db.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
    expect(Number(db.pragma("synchronous", { simple: true }))).toBe(1);
    expect(Number(db.pragma("foreign_keys", { simple: true }))).toBe(1);
    expect(Number(db.pragma("busy_timeout", { simple: true }))).toBe(5000);

    runMigrations(db);
    runMigrations(db); // idempotent second call
    expect(Number(db.pragma("user_version", { simple: true }))).toBe(4);

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name")
      .all("table", "sqlite_%");
    expect(tables).toEqual([
      { name: "artifacts" },
      { name: "diff_comments" },
      { name: "events" },
      { name: "inbox_items" },
      { name: "provider_state" },
      { name: "task_runs" },
      { name: "tasks" },
      { name: "workspaces" }
    ]);

    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir, mainBranch: "main" });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Hello" });
    expect(task).toMatchObject({ profile: "quick_fix", runCount: 0, handoffCount: 0 });
    expect(repo.getTask(task.id)).toEqual(task);
    expect(repo.listTasks()).toEqual([task]);
    const run = repo.createTaskRun({
      taskId: task.id,
      provider: "codex-cli",
      pid: 1234,
      logPath: "data/runs/r1.jsonl",
      model: "gpt-6.2-sol",
      effort: "high"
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
    expect(repo.getTask(task.id)).toEqual({ ...task, runCount: 1 });
    expect(repo.listTasks()).toEqual([{ ...task, runCount: 1 }]);
    expect(repo.updateTaskStatus(task.id, "running")?.status).toBe("running");
    expect(repo.setTaskWorktree(task.id, dir, "task/demo")).toMatchObject({
      worktreePath: dir,
      branchName: "task/demo"
    });
    repo.clearTaskWorktree(task.id);
    expect(repo.getTask(task.id)).toMatchObject({ worktreePath: null, branchName: null });

    expect(repo.getTaskRun(run.id)).toEqual(run);
    expect(run).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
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
  });

  it("persists inbox items and artifacts and resolves pending items only once", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-phase2-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "First task" });
    const otherTask = repo.createTask({ workspaceId: ws.id, prompt: "Other task" });
    const run = repo.createTaskRun({
      taskId: task.id, provider: "codex-cli", pid: null, logPath: "run.jsonl"
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T19:00:00.000Z"));
    const inbox = repo.createInboxItem({
      taskId: task.id,
      runId: run.id,
      kind: "permission",
      title: "Approve command",
      detail: "pnpm test",
      payload: { command: "pnpm test" }
    });
    expect(inbox).toMatchObject({ status: "pending", resolutionNote: null, resolvedAt: null });
    vi.setSystemTime(new Date("2026-12-23T19:00:01.000Z"));
    const otherInbox = repo.createInboxItem({
      taskId: otherTask.id, kind: "doom_loop", title: "Repeated error", detail: "Same error"
    });
    expect(otherInbox).toMatchObject({ runId: null, payload: {}, status: "pending" });
    expect(repo.getInboxItem(inbox.id)).toEqual(inbox);
    expect(repo.getInboxItem("missing")).toBeNull();
    expect(repo.listInboxItems()).toEqual([inbox, otherInbox]);
    expect(repo.listInboxItems({ status: "pending", taskId: task.id })).toEqual([inbox]);
    expect(repo.listInboxItems({ taskId: otherTask.id })).toEqual([otherInbox]);
    vi.setSystemTime(new Date("2026-12-23T19:00:02.000Z"));
    const resolvedInbox = repo.resolveInboxItem(inbox.id, "approved", "Allowed");
    expect(resolvedInbox).toMatchObject({
      status: "approved", resolutionNote: "Allowed", resolvedAt: "2026-12-23T19:00:02.000Z"
    });
    vi.setSystemTime(new Date("2026-12-23T19:00:03.000Z"));
    expect(repo.resolveInboxItem(inbox.id, "rejected", "Late rejection")).toEqual(resolvedInbox);
    expect(repo.getInboxItem(inbox.id)).toEqual(resolvedInbox);
    expect(repo.resolveInboxItem("missing", "approved")).toBeNull();
    expect(repo.listInboxItems({ status: "pending" })).toEqual([otherInbox]);
    expect(repo.listInboxItems({ status: "pending", taskId: task.id })).toEqual([]);
    expect(repo.listInboxItems({ status: "approved" })).toEqual([resolvedInbox]);

    const artifact = repo.createArtifact({
      taskId: task.id,
      runId: run.id,
      kind: "evidence_bundle",
      title: "Evidence Bundle",
      payload: { checks: [{ name: "test", ok: true }] }
    });
    const otherArtifact = repo.createArtifact({
      taskId: otherTask.id, kind: "audit_report", title: "Audit", payload: { findings: [] }
    });
    expect(otherArtifact.runId).toBeNull();
    expect(repo.listArtifactsByTask(task.id)).toEqual([artifact]);
    expect(repo.listArtifactsByTask(otherTask.id)).toEqual([otherArtifact]);
    expect(repo.listArtifactsByTask("missing")).toEqual([]);

    db.prepare("DELETE FROM task_runs WHERE id = ?").run(run.id);
    expect(repo.getInboxItem(inbox.id)?.runId).toBeNull();
    expect(repo.listArtifactsByTask(task.id)[0]?.runId).toBeNull();
    db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
    expect(repo.getInboxItem(inbox.id)).toBeNull();
    expect(repo.listArtifactsByTask(task.id)).toEqual([]);
    expect(repo.getInboxItem(otherInbox.id)).toEqual(otherInbox);
  });

  it("migrates existing version 1 tasks and runs with backward-compatible defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-migrate-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    db.exec(fs.readFileSync(new URL("./migrations/001_init.sql", import.meta.url), "utf8"));
    db.pragma("user_version = 1");
    const now = "2026-12-23T19:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-old", "Old workspace", dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-old", "ws-old", "Old task", "running", now, now);
    db.prepare("INSERT INTO task_runs (id, task_id, provider, status, log_path, started_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("run-old", "task-old", "codex-cli", "running", "old.jsonl", now);

    runMigrations(db);
    runMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(4);
    const repo = new DaemonRepository(db);
    expect(repo.getTask("task-old")).toMatchObject({
      prompt: "Old task", profile: "quick_fix", runCount: 1, handoffCount: 0
    });
    expect(repo.getTaskRun("run-old")).toMatchObject({
      provider: "codex-cli", membershipId: null, externalSessionId: null, handoffFromRunId: null,
      errorClass: null, summary: null, model: null, effort: null
    });
  });

  it("preserves provider runtime state when membership config changes and renews expired windows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-provider-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const cfg: ProviderMembershipConfig = {
      id: "codex-primary",
      adapter: "codex-cli",
      label: "Primary",
      binary: "codex",
      priority: 1,
      enabled: true,
      concurrencyLimit: 2,
      windowLimit: 50,
      windowDurationSec: 60
    };

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T19:00:00.000Z"));
    expect(repo.getProviderState(cfg.id)).toBeNull();
    repo.upsertProviderState(cfg);
    expect(repo.getProviderState(cfg.id)).toEqual({
      membershipId: cfg.id,
      adapter: cfg.adapter,
      label: cfg.label,
      priority: cfg.priority,
      enabled: true,
      healthStatus: "unknown",
      activeRuns: 0,
      concurrencyLimit: 2,
      windowCount: 0,
      windowLimit: 50,
      windowStartedAt: null,
      cooldownUntil: null,
      lastError: null,
      lastHealthCheckAt: null,
      manualResetAt: null
    });
    repo.resetProviderCooldown(cfg.id);
    repo.updateProviderHealth(cfg.id, "healthy", null);
    repo.incrementProviderWindow(cfg.id, cfg.windowDurationSec);
    vi.setSystemTime(new Date("2026-12-23T19:00:30.000Z"));
    repo.incrementProviderWindow(cfg.id, cfg.windowDurationSec);
    const until = "2026-12-23T19:02:00.000Z";
    repo.markProviderCooldown(cfg.id, until, "429 rate limit");

    const updated = { ...cfg, adapter: "claude-code", label: "Updated", priority: 2, enabled: false, concurrencyLimit: 3, windowLimit: 100 };
    repo.upsertProviderState(updated);
    const state = repo.getProviderState(cfg.id);
    expect(state).toMatchObject({
      adapter: updated.adapter,
      label: updated.label,
      priority: updated.priority,
      enabled: false,
      concurrencyLimit: 3,
      windowLimit: 100,
      healthStatus: "cooldown",
      cooldownUntil: until,
      windowCount: 2,
      windowStartedAt: "2026-12-23T19:00:00.000Z",
      lastError: "429 rate limit",
      lastHealthCheckAt: "2026-12-23T19:00:00.000Z",
      manualResetAt: "2026-12-23T19:00:00.000Z"
    });
    expect(repo.listProviderStates()).toEqual([state]);

    vi.setSystemTime(new Date("2026-12-23T19:01:00.000Z"));
    repo.incrementProviderWindow(cfg.id, cfg.windowDurationSec);
    expect(repo.getProviderState(cfg.id)).toMatchObject({
      windowCount: 1,
      windowStartedAt: "2026-12-23T19:01:00.000Z",
      cooldownUntil: until
    });
    repo.resetProviderCooldown(cfg.id);
    expect(repo.getProviderState(cfg.id)).toMatchObject({
      cooldownUntil: null,
      manualResetAt: "2026-12-23T19:01:00.000Z"
    });
    expect(repo.getProviderState(cfg.id)?.healthStatus).not.toBe("cooldown");
  });

  it("applies migration 003_phase1b and persists acpConfig, diff_comments, and unavailable health", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-1b-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(4);

    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
    expect(ws.acpConfig).toBeNull();
    expect(ws.allowBootstrapCommands).toBe(false);
    expect(repo.getWorkspace(ws.id)).toEqual(ws);

    const cfg = AcpProjectConfigSchema.parse({ version: 1, bootstrap: { link: ["node_modules"] } });
    const updatedWs = repo.updateWorkspaceAcpConfig(ws.id, cfg, true);
    expect(updatedWs?.acpConfig?.bootstrap.link).toEqual(["node_modules"]);
    expect(updatedWs?.allowBootstrapCommands).toBe(true);
    expect(repo.updateWorkspaceAcpConfig(ws.id, cfg)?.allowBootstrapCommands).toBe(true);

    db.prepare("UPDATE workspaces SET acp_config_json = ? WHERE id = ?").run("{not json", ws.id);
    expect(repo.getWorkspace(ws.id)?.acpConfig).toBeNull();
    db.prepare("UPDATE workspaces SET acp_config_json = ? WHERE id = ?").run('{"version":2}', ws.id);
    expect(repo.getWorkspace(ws.id)?.acpConfig).toBeNull();

    const task = repo.createTask({ workspaceId: ws.id, prompt: "test comments" });
    const run = repo.createTaskRun({
      taskId: task.id,
      provider: "codex-cli",
      pid: null,
      logPath: path.join(dir, "r.jsonl")
    });
    const created = repo.createDiffComment({
      taskId: task.id,
      filePath: "src/index.ts",
      startLine: 2,
      endLine: 5,
      codeSnippet: "const a = 1;",
      body: "Use const"
    });
    expect(created.status).toBe("open");
    expect(repo.getDiffComment(created.id)).toEqual(created);
    repo.setDiffCommentRun(created.id, run.id);
    expect(repo.findDiffCommentByRunId(run.id)?.id).toBe(created.id);

    const resolved = repo.updateDiffCommentStatus(created.id, "resolved");
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.resolvedAt).not.toBeNull();
    expect(repo.listDiffComments(task.id)).toHaveLength(1);

    repo.upsertProviderState({
      id: "agy-test",
      adapter: "antigravity-cli",
      label: "AGY",
      binary: "agy",
      priority: 3,
      concurrencyLimit: 1,
      windowLimit: 50,
      windowDurationSec: 18000,
      enabled: true
    });
    repo.markProviderUnavailable("agy-test", "ENOENT");
    expect(repo.getProviderState("agy-test")).toMatchObject({
      healthStatus: "unavailable",
      lastError: "ENOENT"
    });
  });

  it("stores task profiles, run metadata and per-task run and handoff counts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-runs-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Debug", profile: "deep_debug" });
    const emptyTask = repo.createTask({ workspaceId: ws.id, prompt: "Pending" });
    const firstRun = repo.createTaskRun({
      taskId: task.id, provider: "codex-cli", pid: null, logPath: "first.jsonl", membershipId: "codex-primary"
    });
    expect(firstRun).toMatchObject({
      membershipId: "codex-primary", externalSessionId: null, handoffFromRunId: null, errorClass: null, summary: null
    });
    repo.updateTaskRunSession(firstRun.id, "session-1");
    repo.finishTaskRun(firstRun.id, "failed", 1, { errorClass: "rate_limit", summary: "429 rate limit" });
    const handoff = repo.createTaskRun({
      taskId: task.id, provider: "claude-code", pid: null, logPath: "second.jsonl", membershipId: "claude-backup",
      handoffFromRunId: firstRun.id
    });
    expect(repo.getTaskRun(firstRun.id)).toMatchObject({
      membershipId: "codex-primary", externalSessionId: "session-1", errorClass: "rate_limit", summary: "429 rate limit"
    });
    expect(repo.getTaskRun(handoff.id)).toEqual(handoff);
    expect(handoff.handoffFromRunId).toBe(firstRun.id);
    const countedTask = { ...task, runCount: 2, handoffCount: 1 };
    expect(repo.getTask(task.id)).toEqual(countedTask);
    expect(repo.getTask(emptyTask.id)).toEqual(emptyTask);
    expect(emptyTask).toMatchObject({ profile: "quick_fix", runCount: 0, handoffCount: 0 });
    expect(repo.listTasks()).toHaveLength(2);
    expect(repo.listTasks()).toEqual(expect.arrayContaining([countedTask, emptyTask]));
  });
});
