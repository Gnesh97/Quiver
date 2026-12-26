import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive, processStartTime, spawnProcess, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { reconcileOnStartup } from "./reconcile.js";

vi.mock("@acp/core", async (original) => {
  const actual = await original<{ processStartTime: typeof processStartTime }>();
  return { ...actual, processStartTime: vi.fn(actual.processStartTime) };
});

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

describe("reconcileOnStartup", () => {
  it.each([
    ["kills the process of an orphaned run", 0, false],
    ["does not kill a process that is older than the run", -3_600_000, true],
    ["does not kill a process that took over the PID later", 3_600_000, true],
    ["does not kill a process of unknown age, and says so", NaN, true]
  ] as const)("%s, marks the run reconciled and the task failed", async (_name, ageOffset, survives) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);

    const ws = repo.createWorkspace({ name: "w", rootPath: dir, mainBranch: "main" });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "orphan test" });
    repo.updateTaskStatus(task.id, "running");
    const run = repo.createTaskRun({
      taskId: task.id, provider: "codex-cli", pid: null, logPath: path.join(dir, "runs", "orphan.jsonl")
    });
    const orphan = spawnProcess(process.execPath, ["-e", "setTimeout(() => process.exit(0), 50000)"], { cwd: dir });
    const closed = once(orphan, "close");
    try {
      repo.updateTaskRunPid(run.id, orphan.pid!);
      repo.appendEvent({ taskId: task.id, runId: run.id, type: "run.started", payload: {}, logOffset: 0 });
      if (ageOffset !== 0) vi.mocked(processStartTime).mockResolvedValueOnce(Number.isNaN(ageOffset) ? null : Date.now() + ageOffset);

      const count = await reconcileOnStartup(repo, new WorktreeManager());
      expect(count).toBe(1);
      expect(isProcessAlive(orphan.pid!)).toBe(survives);
      const warnings = repo.listEventsByTask(task.id).filter((e) => e.type === "task.warning").map((e) => e.payload.summary);
      expect(warnings).toEqual(Number.isNaN(ageOffset) ? [expect.stringContaining(`process ${orphan.pid}`)] : []);
      expect(repo.getTaskRun(run.id)?.status).toBe("reconciled");
      expect(repo.getTask(task.id)?.status).toBe("failed");
    } finally {
      try {
        if (orphan.pid && isProcessAlive(orphan.pid)) orphan.kill();
        await closed;
      } finally {
        db.close();
      }
    }
  });

  it("reconciles a run without a PID, records the event, and prunes worktrees", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const task = repo.createTask({ workspaceId: ws.id, prompt: "interrupted spawn" });
      repo.updateTaskStatus(task.id, "running");
      const run = repo.createTaskRun({
        taskId: task.id,
        provider: "codex-cli",
        pid: null,
        logPath: path.join(dir, "runs", "orphan.jsonl")
      });
      const worktreeManager = new WorktreeManager();
      const prune = vi.spyOn(worktreeManager, "pruneWorktrees").mockResolvedValue(undefined);

      expect(await reconcileOnStartup(repo, worktreeManager)).toBe(1);
      expect(repo.getTaskRun(run.id)?.status).toBe("reconciled");
      expect(repo.getTask(task.id)?.status).toBe("failed");
      expect(repo.listEventsByTask(task.id)).toEqual([
        expect.objectContaining({
          type: "run.reconciled",
          runId: run.id,
          payload: { reason: "daemon_restarted_while_running", previousPid: null }
        })
      ]);
      expect(prune).toHaveBeenCalledWith(dir);
      expect(await reconcileOnStartup(repo, worktreeManager)).toBe(0);
      expect(repo.listEventsByTask(task.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("fails tasks left running without an active run after a crash between handoffs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const task = repo.createTask({ workspaceId: ws.id, prompt: "mid-handoff crash" });
      repo.updateTaskStatus(task.id, "running");

      expect(await reconcileOnStartup(repo, new WorktreeManager())).toBe(1);
      expect(repo.getTask(task.id)?.status).toBe("failed");
      expect(repo.listEventsByTask(task.id)).toEqual([
        expect.objectContaining({
          type: "run.reconciled",
          runId: null,
          payload: { reason: "daemon_restarted_without_active_run" }
        })
      ]);
    } finally {
      db.close();
    }
  });

  it("idles running chat sessions and removes leftover CLI configs but keeps logs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const session = repo.createChatSession({ workspaceId: ws.id });
      repo.updateChatSession(session.id, { status: "running" });
      const runs = path.join(dir, "runs");
      fs.mkdirSync(runs);
      for (const name of ["a-mcp.json", "a-settings.json", "a.jsonl"]) fs.writeFileSync(path.join(runs, name), "{}");

      await reconcileOnStartup(repo, new WorktreeManager(), dir);
      expect(repo.getChatSession(session.id)?.status).toBe("idle");
      expect(fs.readdirSync(runs)).toEqual(["a.jsonl"]);
    } finally {
      db.close();
    }
  });

  it("fails tasks left verifying without an active run after a crash", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const task = repo.createTask({ workspaceId: ws.id, prompt: "mid-verify crash" });
      repo.updateTaskStatus(task.id, "verifying");

      expect(await reconcileOnStartup(repo, new WorktreeManager())).toBe(1);
      expect(repo.getTask(task.id)?.status).toBe("failed");
      expect(repo.listEventsByTask(task.id)).toEqual([
        expect.objectContaining({
          type: "run.reconciled",
          runId: null,
          payload: { reason: "daemon_restarted_without_active_run" }
        })
      ]);
    } finally {
      db.close();
    }
  });
});

describe("reconcileOnStartup workspaces", () => {
  it("repairs a main branch that was stored as heads/<name>", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const stored = repo.createWorkspace({ name: "w", rootPath: dir, mainBranch: "heads/main" });
      const missing = repo.createWorkspace({ name: "gone", rootPath: path.join(dir, "gone"), mainBranch: "heads/main" });
      await reconcileOnStartup(repo, new WorktreeManager());
      expect(repo.getWorkspace(stored.id)!.mainBranch).toBe("main");
      expect(repo.getWorkspace(missing.id)!.mainBranch).toBe("heads/main");
    } finally {
      db.close();
    }
  });
});

describe("reconcileOnStartup specs", () => {
  it("fails spec artifacts left running", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const make = (status: string) =>
        repo.createArtifact({ taskId: null, workspaceId: ws.id, kind: "spec", title: "s", payload: { status } }).id;
      const running = make("running");
      const waiting = make("awaiting_approval");
      const worktreeManager = new WorktreeManager();
      vi.spyOn(worktreeManager, "pruneWorktrees").mockResolvedValue(undefined);

      await reconcileOnStartup(repo, worktreeManager);
      expect(repo.getArtifact(running)!.payload).toEqual({ status: "failed", error: "daemon restarted" });
      expect(repo.getArtifact(waiting)!.payload).toEqual({ status: "awaiting_approval" });
    } finally {
      db.close();
    }
  });
});

describe("reconcileOnStartup DAG tasks", () => {
  it("keeps recoverable tasks queued and fails tasks interrupted during preparation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-rec-"));
    tmpDirs.push(dir);
    const db = openDatabase(path.join(dir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "w", rootPath: dir });
      const dag = repo.createTask({ workspaceId: ws.id, prompt: "dag", specArtifactId: "art_x" });
      const manual = repo.createTask({ workspaceId: ws.id, prompt: "manual" });
      const waiting = repo.createTask({ workspaceId: ws.id, prompt: "wait", queuedStart: { skipVerification: true } });
      const partial = repo.createTask({ workspaceId: ws.id, prompt: "partial", queuedStart: {} });
      const partialDag = repo.createTask({ workspaceId: ws.id, prompt: "partial DAG", specArtifactId: "art_x" });
      repo.setTaskWorktree(partial.id, dir, "acp/partial");
      repo.setTaskWorktree(partialDag.id, dir, "acp/partial-dag");
      const worktreeManager = new WorktreeManager();
      vi.spyOn(worktreeManager, "pruneWorktrees").mockResolvedValue(undefined);

      expect(await reconcileOnStartup(repo, worktreeManager)).toBe(3);
      expect(repo.getTask(dag.id)?.status).toBe("queued");
      expect(repo.getTask(waiting.id)?.status).toBe("queued");
      expect(repo.getTask(manual.id)?.status).toBe("failed");
      expect(repo.getTask(partial.id)?.status).toBe("failed");
      expect(repo.getTask(partialDag.id)?.status).toBe("failed");
    } finally {
      db.close();
    }
  });
});
