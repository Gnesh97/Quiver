import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpProjectConfigSchema, type ProviderMembershipConfig } from "@acp/shared";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository, escapeFtsQuery } from "./repository.js";
import { VaultStore } from "./vault-store.js";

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
  it("migrates existing workspaces and round-trips attached folders", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    const migrations = new URL("./migrations/", import.meta.url);
    for (const file of fs.readdirSync(migrations).filter((name) => Number(name.split("_")[0]) <= 17).sort()) {
      db.exec(fs.readFileSync(new URL(file, migrations), "utf8"));
    }
    db.pragma("user_version = 17");
    const repo = new DaemonRepository(db);
    const { id } = repo.createWorkspace({ name: "demo", rootPath: dir });

    runMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(28);
    expect(repo.getWorkspace(id)?.attachedFolders).toEqual([]);
    expect(repo.getWorkspace(id)?.vaultSubpath).toBeNull();
    const folders = [
      { id: "docs", path: path.join(dir, "docs"), label: "Docs", access: "read-only" },
      { id: "notes", path: path.join(dir, "notes"), label: "Notes", access: "read-write" }
    ] as const;
    expect(repo.updateWorkspaceAttachedFolders(id, [...folders]).attachedFolders).toEqual(folders);
    expect(repo.getWorkspace(id)?.attachedFolders).toEqual(folders);

    const writeJson = db.prepare("UPDATE workspaces SET attached_folders_json = ? WHERE id = ?");
    for (const corrupt of ["{", '[{"path":"missing-required-fields"}]']) {
      writeJson.run(corrupt, id);
      expect(repo.getWorkspace(id)?.attachedFolders).toEqual([]);
    }
  });

  it("persists task permission modes and queued launch options", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const { id: workspaceId } = repo.createWorkspace({ name: "demo", rootPath: dir });
    const ask = repo.createTask({ workspaceId, prompt: "Ask", permissionMode: "ask", queuedStart: { permissionMode: "ask" } });
    const auto = repo.createTask({ workspaceId, prompt: "Full auto", permissionMode: "full_auto" });

    expect(repo.getTask(ask.id)?.permissionMode).toBe("ask");
    expect(repo.getTask(auto.id)?.permissionMode).toBe("full_auto");
    expect(repo.models.queuedStart(ask.id)?.permissionMode).toBe("ask");
    expect(repo.setTaskPermissionMode(ask.id, "full_auto")).toMatchObject({ id: ask.id, permissionMode: "full_auto" });
    expect(repo.getTask(ask.id)?.permissionMode).toBe("full_auto");
    expect(repo.setTaskPermissionMode("missing", "full_auto")).toBeNull();
    expect(() => db.prepare("UPDATE tasks SET permission_mode = ? WHERE id = ?").run("invalid", ask.id)).toThrow(/CHECK/);
  });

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
    expect(Number(db.pragma("user_version", { simple: true }))).toBe(28);

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? ORDER BY name")
      .all("table", "sqlite_%");
    expect(tables).toEqual([
      { name: "artifacts" },
      { name: "chat_messages" },
      { name: "chat_sessions" },
      { name: "chat_usage" },
      { name: "checkpoints" },
      { name: "cli_skill_choices" },
      { name: "diff_comments" },
      { name: "events" },
      { name: "failure_signatures" },
      { name: "inbox_items" },
      { name: "memory_items" },
      { name: "memory_items_fts" },
      { name: "memory_items_fts_config" },
      { name: "memory_items_fts_data" },
      { name: "memory_items_fts_docsize" },
      { name: "memory_items_fts_idx" },
      { name: "playbooks" },
      { name: "provider_state" },
      { name: "quota_notices" },
      { name: "quota_snapshots" },
      { name: "run_skills" },
      { name: "run_usage" },
      { name: "skill_installs" },
      { name: "skill_prefs" },
      { name: "skill_trust" },
      { name: "task_runs" },
      { name: "task_skills" },
      { name: "tasks" },
      { name: "usage_baselines" },
      { name: "vault_syncs" },
      { name: "workspaces" }
    ]);

    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: dir, mainBranch: "main" });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Hello" });
    expect(task).toMatchObject({ profile: "quick_fix", permissionMode: "auto_edit", runCount: 0, handoffCount: 0 });
    expect(repo.getTask(task.id)).toEqual(task);
    expect(repo.listTasks()).toEqual([task]);
    const denied = { target: "git push", reason: "blocked", count: 1 };
    repo.setTaskDenied(task.id, denied);
    expect(repo.getTask(task.id)?.denied).toEqual(denied);
    repo.setTaskDenied(task.id, null);
    expect(repo.getTask(task.id)?.denied).toBeUndefined();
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
    expect(db.pragma("user_version", { simple: true })).toBe(28);
    const repo = new DaemonRepository(db);
    expect(repo.getTask("task-old")).toMatchObject({
      prompt: "Old task", profile: "quick_fix", permissionMode: "auto_edit", runCount: 1, handoffCount: 0
    });
    expect(repo.getTaskRun("run-old")).toMatchObject({
      provider: "codex-cli", membershipId: null, externalSessionId: null, handoffFromRunId: null,
      errorClass: null, summary: null, model: null, effort: null
    });
    expect(repo.getTask("task-old")?.chatSessionId).toBeNull();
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
      manualResetAt: null,
      quota: []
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
    expect(db.pragma("user_version", { simple: true })).toBe(28);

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

it("keeps archived chat tasks and clears the archive when reopened", () => {
  const { repo, ws } = openRepo("acp-archive-");
  const chat = repo.createChatSession({ workspaceId: ws.id });
  const task = repo.createTask({ workspaceId: ws.id, prompt: "p", chatSessionId: chat.id });
  expect(task.archivedAt).toBeNull();
  repo.updateTaskStatus(task.id, "done");
  const archived = repo.setTaskArchived(task.id, true);
  expect(archived?.archivedAt).toEqual(expect.any(String));
  expect(repo.listTasksByChatSession(chat.id)).toEqual([archived]);
  expect(repo.updateTaskStatus(task.id, "failed")?.archivedAt).toBe(archived?.archivedAt);
  expect(repo.updateTaskStatus(task.id, "running")?.archivedAt).toBeNull();
});

function openRepo(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  databases.push(db);
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
  const otherWs = repo.createWorkspace({ name: "other", rootPath: path.join(dir, "other") });
  const assertFtsIntegrity = () =>
    db.exec("INSERT INTO memory_items_fts(memory_items_fts, rank) VALUES ('integrity-check', 1)");
  return { db, repo, ws, otherWs, assertFtsIntegrity };
}

describe("vault sync persistence", () => {
  const vaultSubpath = "🏰 300-Projects/app";

  it("persists and clears the workspace vault subpath", () => {
    const { repo, ws } = openRepo("acp-db-vault-path-");
    expect(ws.vaultSubpath).toBeNull();
    expect(repo.updateWorkspaceVaultSubpath(ws.id, vaultSubpath).vaultSubpath).toBe(vaultSubpath);
    expect(repo.getWorkspace(ws.id)?.vaultSubpath).toBe(vaultSubpath);
    expect(repo.updateWorkspaceVaultSubpath(ws.id, null).vaultSubpath).toBeNull();
    expect(repo.getWorkspace(ws.id)?.vaultSubpath).toBeNull();
  });

  it("stores sync updates across reopen and omits internal paths from the public list", () => {
    const { db, repo, ws, otherWs } = openRepo("acp-db-vault-sync-");
    const store = new VaultStore(db);
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Update vault" });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const vaultRoot = path.join(ws.rootPath, "vault");
    const sync = store.createSync({ workspaceId: ws.id, taskId: task.id, mode: "direct_undo", vaultSubpath, vaultRoot });
    expect(sync.id).toMatch(/^vs_[0-9a-f]{8}$/);
    expect(sync).toMatchObject({
      workspaceId: ws.id, taskId: task.id, mode: "direct_undo", vaultSubpath, status: "running", summary: "",
      edits: [], commitSha: null, vaultRoot, snapshotPath: null, undoNotice: null, error: null,
      createdAt: "2026-12-24T06:00:00.000Z", updatedAt: "2026-12-24T06:00:00.000Z"
    });
    expect(store.getSync(sync.id)).toEqual(sync);

    const newer = store.createSync({ workspaceId: ws.id, mode: "preview", vaultSubpath, status: "pending_review" });
    expect(newer).toMatchObject({ taskId: null, status: "pending_review", vaultRoot: null });
    vi.setSystemTime(new Date("2026-12-24T06:00:01.000Z"));
    const patch = {
      status: "applied" as const,
      summary: "Updated notes",
      edits: [{ relPath: `${vaultSubpath}/notes.md`, action: "update" as const, summary: "Add note", content: "# Notes\n",
        baseHash: "base-hash", appliedHash: "applied-hash" }],
      commitSha: "commit-sha",
      snapshotPath: path.join(ws.rootPath, "snapshot.json")
    };
    const applied = { ...sync, ...patch, updatedAt: "2026-12-24T06:00:01.000Z" };
    expect(store.updateSync(sync.id, patch)).toEqual(applied);
    expect(store.updateSync("missing", patch)).toBeNull();

    const dbPath = db.name;
    db.close();
    databases.pop();
    const reopened = openDatabase(dbPath);
    databases.push(reopened);
    runMigrations(reopened);
    const reopenedStore = new VaultStore(reopened);
    expect(reopenedStore.getSync(sync.id)).toEqual(applied);
    const listed = reopenedStore.listSyncsByWorkspace(ws.id);
    expect(listed.map((record) => record.id)).toEqual([newer.id, sync.id]);
    expect(listed[1]).toMatchObject({ status: "applied", edits: patch.edits, commitSha: patch.commitSha });
    expect(listed[1]).not.toHaveProperty("snapshotPath");
    expect(listed[1]).not.toHaveProperty("vaultRoot");
    expect(reopenedStore.listSyncsByWorkspace(ws.id, 1)).toEqual(listed);
    expect(reopenedStore.listSyncsByWorkspace(otherWs.id)).toEqual([]);
    expect(reopenedStore.updateSync(sync.id, { commitSha: null, snapshotPath: null })).toEqual({
      ...applied, commitSha: null, snapshotPath: null
    });
    expect(reopenedStore.listSyncsByWorkspace(ws.id, 1)).toEqual(listed.slice(0, 1));
  });

  it("keeps old actionable syncs alongside the newest 20 records", () => {
    const { db, ws, otherWs } = openRepo("acp-db-vault-history-");
    const store = new VaultStore(db);
    const input = { workspaceId: ws.id, mode: "preview" as const, vaultSubpath };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const pending = store.createSync({ ...input, status: "pending_review" });
    const undoable = store.createSync({ ...input, mode: "direct_undo", status: "applied" });
    store.updateSync(undoable.id, { snapshotPath: path.join(ws.rootPath, "snapshot.json") });
    const running = store.createSync(input);
    const applying = store.createSync({ ...input, status: "applying" });

    vi.setSystemTime(new Date("2026-12-24T06:00:01.000Z"));
    const newerIds = Array.from({ length: 25 }, (_, index) => store.createSync({
      ...input, status: index % 2 === 0 ? "discarded" : "undone"
    }).id);
    store.createSync({ ...input, workspaceId: otherWs.id, status: "pending_review" });

    expect(store.listSyncsByWorkspace(ws.id).map(({ id }) => id)).toEqual([
      ...newerIds.slice(-20).reverse(), applying.id, running.id, undoable.id, pending.id
    ]);
  });

  it("lets only the first apply or discard claim succeed", () => {
    const { db, ws } = openRepo("acp-db-vault-claim-");
    const store = new VaultStore(db);
    const input = { workspaceId: ws.id, mode: "preview" as const, vaultSubpath, status: "pending_review" as const };
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const toApply = store.createSync(input);
    const toDiscard = store.createSync(input);
    const updatedAt = "2026-12-24T06:00:01.000Z";
    vi.setSystemTime(new Date(updatedAt));

    expect(store.claimForApply(toApply.id)).toEqual({ ...toApply, status: "applying", updatedAt });
    expect(store.claimForDiscard(toApply.id)).toBeNull();
    expect(store.claimForDiscard(toDiscard.id)).toEqual({ ...toDiscard, status: "discarded", updatedAt });
    expect(store.claimForApply(toDiscard.id)).toBeNull();
  });

  it("lists running and applying syncs for startup recovery", () => {
    const { db, ws } = openRepo("acp-db-vault-interrupted-");
    const store = new VaultStore(db);
    const input = { workspaceId: ws.id, mode: "preview" as const, vaultSubpath };
    const running = store.createSync(input);
    const pending = store.createSync({ ...input, status: "pending_review" });
    const applying = store.updateSync(pending.id, { status: "applying" });
    expect(applying).toMatchObject({ status: "applying" });
    store.createSync({ ...input, status: "pending_review" });
    store.createSync({ ...input, status: "applied" });

    const interrupted = store.listInterruptedSyncs();
    expect(interrupted).toHaveLength(2);
    expect(interrupted).toEqual(expect.arrayContaining([running, applying]));
  });

  it("detects non-failed syncs for the requested task", () => {
    const { db, repo, ws } = openRepo("acp-db-vault-task-");
    const store = new VaultStore(db);
    const input = { workspaceId: ws.id, mode: "preview" as const, vaultSubpath };
    const failedTask = repo.createTask({ workspaceId: ws.id, prompt: "Retry vault sync" });
    store.createSync({ ...input, taskId: failedTask.id, status: "failed" });

    for (const status of ["pending_review", "applied", "running", "applying"] as const) {
      const task = repo.createTask({ workspaceId: ws.id, prompt: `Vault sync ${status}` });
      store.createSync({ ...input, taskId: task.id, status: "failed" });
      store.createSync({ ...input, taskId: task.id, status });
      expect(store.hasNonFailedSyncForTask(task.id)).toBe(true);
    }
    expect(store.hasNonFailedSyncForTask(failedTask.id)).toBe(false);
  });

  it("reads valid edits alongside corrupt entries and falls back for malformed JSON", () => {
    const { db, ws } = openRepo("acp-db-vault-corrupt-");
    const store = new VaultStore(db);
    const edit = { relPath: "notes.md", action: "create" as const, summary: "Add note", content: "# Notes\n",
      baseHash: null, appliedHash: null };
    const sync = store.createSync({ workspaceId: ws.id, mode: "preview", vaultSubpath, edits: [edit] });
    expect(sync.edits).toEqual([edit]);

    const writeJson = db.prepare("UPDATE vault_syncs SET edits_json = ? WHERE id = ?");
    writeJson.run(JSON.stringify([null, edit, { ...edit, relPath: "../notes.md" }]), sync.id);
    expect(store.getSync(sync.id)?.edits).toEqual([edit]);
    expect(store.listSyncsByWorkspace(ws.id)[0]?.edits).toEqual([edit]);
    for (const corrupt of ["{", "{}"]) {
      writeJson.run(corrupt, sync.id);
      expect(store.getSync(sync.id)?.edits).toEqual([]);
      expect(store.listSyncsByWorkspace(ws.id)[0]?.edits).toEqual([]);
    }
  });
});

describe("escapeFtsQuery", () => {
  it("strips FTS5 syntax characters and quotes each remaining token", () => {
    expect(escapeFtsQuery('foo" bar* -baz:qux')).toBe('"foo" AND "bar" AND "baz" AND "qux"');
    expect(escapeFtsQuery("^a (b) {c} [d] e\\f g-h")).toBe(
      '"a" AND "b" AND "c" AND "d" AND "e" AND "f" AND "g" AND "h"'
    );
  });

  it("quotes operator words so they are searched as plain text", () => {
    expect(escapeFtsQuery("x or NOT")).toBe('"x" AND "or" AND "NOT"');
  });

  it("returns an empty string when nothing searchable remains", () => {
    for (const raw of ["", "   ", '"""', "*-:()", ". , ; ' !"]) {
      expect(escapeFtsQuery(raw)).toBe("");
    }
  });

  it("drops punctuation-only tokens and NUL bytes", () => {
    expect(escapeFtsQuery("foo . bar")).toBe('"foo" AND "bar"');
    expect(escapeFtsQuery("foo\u0000bar")).toBe('"foo" AND "bar"');
  });
});

describe("Phase 3A memory repository", () => {
  it("round-trips items and searches title, content, and tags within one workspace", () => {
    const { repo, ws, otherWs } = openRepo("acp-db-mem-");
    const item = repo.createMemoryItem({
      workspaceId: ws.id, kind: "decision", title: "Journal setting",
      content: "Readers never block the writer.", tags: ["sqlite"]
    });
    const rule = repo.createMemoryItem({ workspaceId: ws.id, kind: "rule", title: "Journal rule", content: "c" });
    const foreign = repo.createMemoryItem({
      workspaceId: otherWs.id, kind: "decision", title: "Journal setting", content: "c", tags: ["sqlite"]
    });

    expect(item).toMatchObject({ status: "active", supersededBy: null, sourceTaskId: null, tags: ["sqlite"] });
    expect(repo.getMemoryItem(item.id)).toEqual(item);
    expect(repo.getMemoryItem("missing")).toBeNull();
    for (const query of ["setting", "writer", "sqlite"]) {
      expect(repo.searchMemoryItems(ws.id, query)).toEqual([item]);
    }
    expect(repo.searchMemoryItems(otherWs.id, "setting")).toEqual([foreign]);
    expect(repo.searchMemoryItems(ws.id, "journal", { kind: "rule" })).toEqual([rule]);
    expect(repo.searchMemoryItems(ws.id, "journal", { limit: 1 })).toHaveLength(1);
    expect(repo.searchMemoryItems(ws.id, "absent")).toEqual([]);
    expect(() => repo.searchMemoryItems(ws.id, 'writer" OR (NEAR* . \u0000')).not.toThrow();
    expect(repo.searchMemoryItems(ws.id, "***")).toEqual([]);
    expect(repo.searchMemoryItems(ws.id, "or not")).toEqual([]);
    expect(repo.searchMemoryItems(ws.id, " ")).toEqual(repo.listMemoryItems(ws.id));
    expect(repo.listMemoryItems(ws.id)).toHaveLength(2);
    expect(repo.listMemoryItems(ws.id, { kind: "rule" })).toEqual([rule]);
    expect(repo.listMemoryItems(ws.id, { limit: 1 })).toHaveLength(1);
  });

  it("breaks equal relevance by most recently updated", () => {
    const { repo, ws } = openRepo("acp-db-mem-order-");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const older = repo.createMemoryItem({ workspaceId: ws.id, kind: "note", title: "same", content: "text" });
    vi.setSystemTime(new Date("2026-12-24T06:00:01.000Z"));
    const newer = repo.createMemoryItem({ workspaceId: ws.id, kind: "note", title: "same", content: "text" });
    expect(repo.searchMemoryItems(ws.id, "same")).toEqual([newer, older]);
    expect(repo.listMemoryItems(ws.id)).toEqual([newer, older]);
  });

  it("keeps the FTS index in sync on update, delete, and workspace cascade", () => {
    const { db, repo, ws, assertFtsIntegrity } = openRepo("acp-db-mem-sync-");
    const item = repo.createMemoryItem({ workspaceId: ws.id, kind: "note", title: "alpha", content: "c" });

    db.prepare("UPDATE memory_items SET title = ? WHERE id = ?").run("bravo", item.id);
    expect(repo.searchMemoryItems(ws.id, "alpha")).toEqual([]);
    expect(repo.searchMemoryItems(ws.id, "bravo").map((m) => m.id)).toEqual([item.id]);
    assertFtsIntegrity();

    const matches = db.prepare("SELECT COUNT(*) AS n FROM memory_items_fts WHERE memory_items_fts MATCH 'bravo'");
    db.prepare("DELETE FROM memory_items WHERE id = ?").run(item.id);
    expect(matches.get()).toEqual({ n: 0 });
    assertFtsIntegrity();

    repo.createMemoryItem({ workspaceId: ws.id, kind: "note", title: "bravo", content: "c" });
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(ws.id);
    expect(matches.get()).toEqual({ n: 0 });
    assertFtsIntegrity();
  });

  it("supersedes once, hides the old item by default, and keeps history on request", () => {
    const { repo, ws, assertFtsIntegrity } = openRepo("acp-db-mem-super-");
    const old = repo.createMemoryItem({ workspaceId: ws.id, kind: "error_fix", title: "lock fix", content: "v1" });
    const { superseded, replacement } = repo.supersedeMemoryItem(old.id, { title: "lock fix", content: "v2" });

    expect(superseded).toMatchObject({ id: old.id, status: "superseded", supersededBy: replacement.id });
    expect(replacement).toMatchObject({ workspaceId: ws.id, kind: "error_fix", status: "active", content: "v2" });
    expect(repo.listMemoryItems(ws.id)).toEqual([replacement]);
    expect(repo.searchMemoryItems(ws.id, "lock")).toEqual([replacement]);
    expect(repo.listMemoryItems(ws.id, { includeSuperseded: true })).toHaveLength(2);
    expect(repo.searchMemoryItems(ws.id, "lock", { includeSuperseded: true })).toHaveLength(2);

    expect(() => repo.supersedeMemoryItem(old.id, { title: "t", content: "c" })).toThrow(/already superseded/);
    expect(() => repo.supersedeMemoryItem("missing", { title: "t", content: "c" })).toThrow(/not found/);
    expect(repo.listMemoryItems(ws.id, { includeSuperseded: true })).toHaveLength(2);
    assertFtsIntegrity();
  });

  it("rolls back the replacement when marking the old item fails", () => {
    const { db, repo, ws } = openRepo("acp-db-mem-rollback-");
    const old = repo.createMemoryItem({ workspaceId: ws.id, kind: "note", title: "keep", content: "v1" });
    db.exec("CREATE TRIGGER block_update BEFORE UPDATE ON memory_items BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => repo.supersedeMemoryItem(old.id, { title: "new", content: "v2" })).toThrow("blocked");
    expect(repo.listMemoryItems(ws.id, { includeSuperseded: true })).toEqual([old]);
  });
});

describe("Phase 3A chat repository", () => {
  it("round-trips sessions and applies partial updates including explicit nulls", () => {
    const { repo, ws, otherWs } = openRepo("acp-db-chat-");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const session = repo.createChatSession({ workspaceId: ws.id });
    expect(session).toMatchObject({
      title: "New Chat", status: "idle", autoWake: false, membershipId: null, externalSessionId: null,
      branchedFromChatId: null
    });
    expect(repo.getChatSession(session.id)).toEqual(session);
    expect(repo.getChatSession("missing")).toBeNull();
    expect(repo.listChatSessions(ws.id)).toEqual([session]);
    expect(repo.listChatSessions(otherWs.id)).toEqual([]);
    expect(repo.getRunningChatSessions()).toEqual([]);

    vi.setSystemTime(new Date("2026-12-24T06:00:01.000Z"));
    const patch = {
      title: "Renamed", membershipId: "claude-primary", adapter: "claude-code", model: "claude-sonnet-5-6",
      effort: "high" as const, externalSessionId: "ext-1", autoWake: true, status: "running" as const
    };
    const running = repo.updateChatSession(session.id, patch);
    expect(running).toEqual({ ...session, ...patch, updatedAt: "2026-12-24T06:00:01.000Z" });
    expect(repo.getRunningChatSessions()).toEqual([running]);

    expect(repo.updateChatSession(session.id, { title: undefined, status: "idle" })).toEqual({
      ...running, status: "idle"
    });
    expect(repo.updateChatSession(session.id, { externalSessionId: null })).toMatchObject({
      externalSessionId: null, membershipId: "claude-primary", title: "Renamed"
    });
    expect(repo.updateChatSession("missing", { title: "x" })).toBeNull();
  });

  it("keeps a waiting message across a reopen and clears it with null", () => {
    const { db, repo, ws } = openRepo("acp-db-queued-");
    const session = repo.createChatSession({ workspaceId: ws.id });
    const queued = { content: "then run the tests", skills: [{ scope: "global" as const, name: "tdd" }] };
    expect(repo.updateChatSession(session.id, { queued })?.queued).toEqual(queued);
    const reopened = openDatabase(db.name);
    try {
      expect(new DaemonRepository(reopened).getChatSession(session.id)?.queued).toEqual(queued);
    } finally {
      reopened.close();
    }
    expect(repo.updateChatSession(session.id, { title: "Other" })?.queued).toEqual(queued);
    expect(repo.updateChatSession(session.id, { queued: null })).not.toHaveProperty("queued");
  });

  it("keeps the files of a waiting message", () => {
    const { repo, ws } = openRepo("acp-db-queued-files-");
    const session = repo.createChatSession({ workspaceId: ws.id });
    repo.updateChatSession(session.id, { queued: { content: "read @attachment:abc/notes.md" } });
    expect(repo.attachmentReferenceTexts()).toContainEqual({ workspaceId: ws.id, text: "read @attachment:abc/notes.md" });
  });

  it("copies branch history in order and retains its origin after source deletion", () => {
    const { repo, ws } = openRepo("acp-db-branch-");
    const source = repo.createChatSession({ workspaceId: ws.id });
    repo.createChatMessage({ chatSessionId: source.id, role: "user", content: "question" });
    repo.createChatMessage({
      chatSessionId: source.id, role: "assistant", content: "reply",
      membershipId: "claude-primary", linkedTaskIds: ["task_1"]
    });
    const history = repo.listChatMessages(source.id);
    const branch = repo.createChatSession({ workspaceId: ws.id, branchedFromChatId: source.id });
    repo.copyChatMessages(branch.id, history);
    expect(repo.listChatMessages(source.id)).toEqual(history);
    repo.deleteRows([], source.id);
    expect(repo.getChatSession(branch.id)?.branchedFromChatId).toBe(source.id);
    const copied = repo.listChatMessages(branch.id);
    expect(copied).toEqual(history.map((message) => ({
      ...message, id: expect.stringMatching(/^msg_/), chatSessionId: branch.id, linkedTaskIds: []
    })));
    for (const message of copied) {
      expect(history.map((original) => original.id)).not.toContain(message.id);
    }
    expect(repo.updateChatSession(branch.id, { branchedFromChatId: null })?.branchedFromChatId).toBeNull();
  });

  it("orders messages by insertion and links tasks, detaching them when the session is deleted", () => {
    const { db, repo, ws } = openRepo("acp-db-chat-link-");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T06:00:00.000Z"));
    const session = repo.createChatSession({ workspaceId: ws.id, title: "Lead", autoWake: true });
    const messages = ["one", "two", "three", "four", "five"].map((content) =>
      repo.createChatMessage({ chatSessionId: session.id, role: "user", content })
    );
    expect(repo.listChatMessages(session.id)).toEqual(messages);
    const linked = repo.createChatMessage({
      chatSessionId: session.id, role: "assistant", content: "done",
      linkedTaskIds: ["task_1"], membershipId: "claude-primary"
    });
    expect(repo.listChatMessages(session.id).at(-1)).toEqual(linked);

    const task = repo.createTask({ workspaceId: ws.id, prompt: "child", chatSessionId: session.id });
    repo.createTask({ workspaceId: ws.id, prompt: "direct" });
    repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "r.jsonl" });
    expect(task.chatSessionId).toBe(session.id);
    expect(repo.listTasksByChatSession(session.id)).toEqual([{ ...task, runCount: 1 }]);
    expect(() => repo.createTask({ workspaceId: ws.id, prompt: "bad", chatSessionId: "missing" })).toThrow();

    db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(session.id);
    expect(repo.getTask(task.id)?.chatSessionId).toBeNull();
    expect(repo.listChatMessages(session.id)).toEqual([]);
  });
});

describe("Phase 3B repository", () => {
  it("migrates version 5 artifacts to their task's workspace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-3b-migrate-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    for (const file of ["001_init", "002_phase1a", "003_phase1b", "004_phase2", "005_phase3a"]) {
      db.exec(fs.readFileSync(new URL(`./migrations/${file}.sql`, import.meta.url), "utf8"));
    }
    db.pragma("user_version = 5");
    const now = "2026-12-24T06:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-old", "Old", dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-old", "ws-old", "Old task", "done", now, now);
    db.prepare("INSERT INTO artifacts (id, task_id, run_id, kind, title, payload_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)")
      .run("art-old", "task-old", "audit_report", "Audit", '{"findings":[]}', now);
    db.prepare("INSERT INTO task_runs (id, task_id, provider, status, log_path, started_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("run-old", "task-old", "codex-cli", "completed", "run.jsonl", now);
    db.prepare("INSERT INTO artifacts (id, task_id, run_id, kind, title, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("art-run", "task-old", "run-old", "evidence_bundle", "Evidence", "{}", now);

    runMigrations(db);
    const repo = new DaemonRepository(db);
    expect(repo.getArtifact("art-old")).toEqual({
      id: "art-old", workspaceId: "ws-old", taskId: "task-old", runId: null, kind: "audit_report",
      title: "Audit", payload: { findings: [] }, createdAt: now
    });
    expect(repo.getArtifact("art-run")).toMatchObject({ workspaceId: "ws-old", taskId: "task-old", runId: "run-old" });
    expect(repo.getTask("task-old")).toMatchObject({
      dependsOn: [], specArtifactId: null, portBase: null, mergeQueuedAt: null
    });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("round-trips a taskless spec artifact through payload updates", () => {
    const { repo, ws, otherWs } = openRepo("acp-db-3b-spec-");
    const spec = repo.createArtifact({ taskId: null, workspaceId: ws.id, kind: "spec", title: "Spec", payload: { status: "running" } });
    expect(spec).toMatchObject({ taskId: null, workspaceId: ws.id, runId: null });
    expect(repo.getArtifact(spec.id)).toEqual(spec);
    const updated = repo.updateArtifactPayload(spec.id, { status: "approved" });
    expect(updated).toEqual({ ...spec, payload: { status: "approved" } });
    expect(repo.listSpecArtifacts(ws.id)).toEqual([updated]);
    expect(repo.listSpecArtifacts(otherWs.id)).toEqual([]);
    expect(repo.updateArtifactPayload("missing", {})).toBeNull();
    expect(repo.getArtifact("missing")).toBeNull();
    expect(() => repo.createArtifact({ taskId: null, kind: "spec", title: "t", payload: {} })).toThrow(/workspace/);

    const task = repo.createTask({ workspaceId: ws.id, prompt: "p" });
    expect(repo.createArtifact({ taskId: task.id, kind: "audit_report", title: "a", payload: {} }).workspaceId).toBe(ws.id);
    expect(() => repo.createArtifact({ taskId: task.id, workspaceId: otherWs.id, kind: "audit_report", title: "a", payload: {} }))
      .toThrow(/another workspace/);
  });

  it("persists dependencies, port bases and the merge queue", () => {
    const { repo, ws, otherWs } = openRepo("acp-db-3b-dag-");
    const a = repo.createTask({ workspaceId: ws.id, prompt: "a", specArtifactId: "art_1" });
    const b = repo.createTask({ workspaceId: ws.id, prompt: "b", specArtifactId: "art_1", dependsOn: [a.id] });
    const plain = repo.createTask({ workspaceId: ws.id, prompt: "plain" });
    const foreign = repo.createTask({ workspaceId: otherWs.id, prompt: "f" });
    expect(repo.getTask(b.id)).toEqual(b);
    expect(b).toMatchObject({ dependsOn: [a.id], specArtifactId: "art_1" });
    expect(repo.updateTaskDependsOn(b.id, [a.id, plain.id])?.dependsOn).toEqual([a.id, plain.id]);

    expect(repo.listQueuedDagTasks().map((t) => t.id)).toEqual([a.id, b.id]);
    repo.updateTaskStatus(a.id, "running");
    expect(repo.listQueuedDagTasks().map((t) => t.id)).toEqual([b.id]);

    expect(repo.listPortBases()).toEqual([]);
    expect(repo.setTaskPortBase(a.id, 41000)?.portBase).toBe(41000);
    repo.setTaskPortBase(b.id, 41010);
    repo.setTaskPortBase(b.id, null);
    expect(repo.listPortBases()).toEqual([41000]);

    repo.setMergeQueuedAt(a.id, "2026-12-24T06:00:02.000Z");
    repo.setMergeQueuedAt(b.id, "2026-12-24T06:00:01.000Z");
    repo.setMergeQueuedAt(foreign.id, "2026-12-24T06:00:00.000Z");
    expect(repo.listMergeQueued(ws.id).map((t) => t.id)).toEqual([b.id, a.id]);
    expect(repo.setMergeQueuedAt(b.id, null)?.mergeQueuedAt).toBeNull();
    expect(repo.listMergeQueued(ws.id).map((t) => t.id)).toEqual([a.id]);
  });
});

describe("GitHub columns", () => {
  it("migrates 009 to 010", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    const migrations = new URL("./migrations/", import.meta.url);
    for (const file of fs.readdirSync(migrations).filter((name) => /^00[1-9]_/.test(name)).sort()) {
      db.exec(fs.readFileSync(new URL(file, migrations), "utf8"));
    }
    db.pragma("user_version = 9");
    const now = "2026-12-25T06:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'old', ?, ?, ?)").run(dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES ('t', 'ws', 'p', 'done', ?, ?)").run(now, now);

    runMigrations(db);

    expect(db.pragma("user_version", { simple: true })).toBe(28);
    expect(new DaemonRepository(db).getTask("t")).toMatchObject({ issueNumber: null, prNumber: null, prUrl: null, prHeadBranch: null, prHeadOid: null, branchPushed: false });
    const comment = db.prepare(
      "INSERT INTO diff_comments (id, task_id, file_path, start_line, end_line, body, status, created_at, external_id) VALUES (?, 't', 'a', 1, 1, 'b', 'open', ?, ?)"
    );
    comment.run("c1", now, "99");
    expect(() => comment.run("c2", now, "99")).toThrow(/UNIQUE/);
    // Comments written in the app have no external id and are not bound by it.
    comment.run("c3", now, null);
    comment.run("c4", now, null);
  });
});

describe("tasks started from a restore point", () => {
  it("stores the parent checkpoint of a task", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-db-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    databases.push(db);
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const workspaceId = repo.createWorkspace({ name: "demo", rootPath: dir, mainBranch: "main", acpConfig: null }).id;

    const child = repo.createTask({ workspaceId, prompt: "p", parentCheckpointId: "ckp_1" });
    const plain = repo.createTask({ workspaceId, prompt: "p" });

    expect(child.parentCheckpointId).toBe("ckp_1");
    expect(repo.getTask(child.id)!.parentCheckpointId).toBe("ckp_1");
    expect(repo.getTask(plain.id)!.parentCheckpointId).toBeNull();
  });
});
