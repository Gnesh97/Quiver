import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterContract, WsServerMessage } from "@acp/shared";
import { ClaudeCodeAdapter } from "@acp/adapters";
import { isProcessAlive, loadAcpConfig, processStartTime, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { readRunLogs } from "../storage/jsonl-logger.js";
import { saveAttachment } from "../storage/attachments.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { fakeAdapter, runCleanups, setup, THREAD } from "./account-routing.test.setup.js";

const tmpDirs: string[] = [];

function createMockRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-"));
  tmpDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

/**
 * The processes among `pids` that were running at `since` and still are. A live PID alone proves nothing: Windows gives
 * the number of an ended process to a new one, such as one of the git commands that remove the worktree.
 */
async function survivors(pids: number[], since: number): Promise<{ pid: number; startedAt: number | null }[]> {
  const found = [];
  for (const pid of pids.filter(isProcessAlive)) {
    const startedAt = await processStartTime(pid);
    // Unknown counts as a survivor, unless it has ended meanwhile. POSIX gives whole seconds, rounded down.
    if (startedAt === null ? isProcessAlive(pid) : startedAt <= since) found.push({ pid, startedAt });
  }
  return found;
}

describe("survivors", () => {
  it("names a process that really outlived a stop, and no newer or ended one", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const exited = once(child, "exit");
    try {
      await once(child, "spawn");
      expect(await survivors([child.pid!], Date.now())).toMatchObject([{ pid: child.pid }]);
      // Started after the stop: the number of an ended process, given to a new one.
      expect(await survivors([child.pid!], Date.now() - 60_000)).toEqual([]);
    } finally {
      child.kill();
      await exited;
    }
    expect(await survivors([child.pid!], Date.now())).toEqual([]);
  }, 40_000);
});

describe("RunOrchestrator", () => {
  it.each([true, false])("records resumed session usage with initial baseline %s", async (hasBaseline) => {
    const adapter = fakeAdapter("codex-cli", { thread: THREAD });
    adapter.capabilities.supportsSessionResume = true;
    adapter.usageIsSessionTotal = true;
    if (hasBaseline) adapter.buildResumeCommand = fakeAdapter("codex-cli").buildResumeCommand;
    const delta = { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2 };
    adapter.readUsage = vi.fn()
      .mockReturnValueOnce(hasBaseline ? delta : null)
      .mockReturnValueOnce({ inputTokens: 20, cachedInputTokens: 8, outputTokens: 4 })
      .mockReturnValueOnce({ inputTokens: 30, cachedInputTokens: 12, outputTokens: 6 });
    const resume = vi.spyOn(adapter, "buildResumeCommand");
    const t = setup([adapter, fakeAdapter("claude-code")]);
    try {
      const addUsage = vi.spyOn(t.repo.insights, "addRunUsage");
      const { task } = await t.orchestrator.startTask(t.ws, "start", { permissionMode: "auto_edit" });
      await t.finished(task.id);
      const followUp = async () => {
        const { run } = await t.orchestrator.runFollowUp(task.id, { prompt: "continue", permissionMode: "auto_edit" });
        await t.finished(task.id);
        return run.id;
      };
      addUsage.mockClear();
      const resumedId = await followUp();
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: THREAD }));
      if (hasBaseline) {
        expect(addUsage).toHaveBeenCalledWith(resumedId, delta);
      } else {
        expect(addUsage).not.toHaveBeenCalled();
        const nextId = await followUp();
        expect(addUsage).toHaveBeenCalledWith(nextId, delta);
      }
    } finally {
      await runCleanups();
    }
  }, 40_000);

  it.each([
    ["the npm init stub", 'echo "Error: no test specified" && exit 1', false],
    ["a real test script", "vitest run", true]
  ] as const)("sets the npm test hint for %s without .acp.yaml", async (_name, test, hasHint) => {
    const repoDir = createMockRepo();
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ scripts: { test } }));
    execFileSync("git", ["add", "package.json"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "add test script"], { cwd: repoDir });

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-npm-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    try {
      runMigrations(db);
      const repo = new DaemonRepository(db);
      const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
      const adapter = new ClaudeCodeAdapter();
      const stop = new Error("stop before spawning the adapter");
      const buildCommand = vi.spyOn(adapter, "buildCommand").mockImplementation(() => { throw stop; });
      const orchestrator = new RunOrchestrator({ repo, worktreeManager: new WorktreeManager(), dataDir, resolveAdapter: () => adapter });

      const { ref } = saveAttachment(dataDir, ws.id, "notes.txt", Uint8Array.of(1));
      const file = path.join(dataDir, "attachments", ws.id, ref.slice("@attachment:".length));
      await expect(orchestrator.startTask(ws, ref, "claude-code")).rejects.toBe(stop);
      expect(buildCommand).toHaveBeenCalledTimes(1);
      const { prompt, addDirs, writableDirs } = buildCommand.mock.calls[0]![0];
      expect(prompt).toContain(file);
      expect(addDirs).toContain(path.dirname(file));
      expect(writableDirs ?? []).not.toContain(path.dirname(file));
      if (hasHint) {
        expect(prompt).toContain("- npm test");
      } else {
        expect(prompt).not.toContain("- npm test");
        expect(prompt).not.toContain("# Tests");
      }
    } finally {
      db.close();
    }
  });

  it("handles ENOENT spawn error without crashing and rolls back worktree", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-data-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });

    const missingAdapter: AdapterContract = {
      id: "codex-cli",
      binary: "definitely-not-installed-binary-xyz",
      capabilities: {
        supportsJsonStream: false,
        supportsMidFlightSteering: false,
        supportsSessionResume: false,
        supportsMcpInjection: false,
        supportsEffortFlag: false,
        supportsApprovalHook: false
      },
      buildCommand: ({ cwd }) => ({ command: "definitely-not-installed-binary-xyz", args: [], cwd }),
      buildResumeCommand: ({ cwd }) => ({ command: "definitely-not-installed-binary-xyz", args: [], cwd }),
      healthCheck: async () => ({ ok: false, version: null, error: "not installed" }),
      classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
      parseLine: (line, stream) => ({ type: "run.output", summary: line, data: { stream }, highSignal: false })
    };

    const orchestrator = new RunOrchestrator({
      repo,
      worktreeManager: new WorktreeManager(),
      dataDir,
      resolveAdapter: () => missingAdapter
    });
    // A locked test database must not keep the port reserved.
    const rmSync = fs.rmSync.bind(fs);
    const locked = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).startsWith(path.join(dataDir, "tmp"))) throw new Error("EBUSY");
      rmSync(target, options);
    });

    await expect(orchestrator.startTask(ws, "will fail", "codex-cli")).rejects.toThrow();
    const tasks = repo.listTasks();
    expect(tasks).toHaveLength(1);
    const failedTask = tasks[0]!;
    expect(failedTask.status).toBe("failed");
    expect(failedTask.worktreePath).toBeNull();
    expect(failedTask.branchName).toBeNull();
    expect(repo.listTaskRuns(failedTask.id)[0]?.status).toBe("failed");
    expect(repo.listEventsByTask(failedTask.id).some((e) => e.type === "run.error")).toBe(true);
    const wtDir = path.join(dataDir, "worktrees", ws.id, failedTask.id);
    expect(fs.existsSync(wtDir)).toBe(false);
    expect(failedTask.portBase).toBeNull();
    expect(locked).toHaveBeenCalled();
    locked.mockRestore();
    expect(execFileSync("git", ["branch", "--list", `acp/${failedTask.id}`], { cwd: repoDir, encoding: "utf8" }).trim()).toBe("");
    db.close();
  });

  it("writes all lines to JSONL but persists only high-signal events to SQLite", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-sig-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });

    const adapter: AdapterContract = {
      id: "codex-cli",
      binary: process.execPath,
      capabilities: {
        supportsJsonStream: true,
        supportsMidFlightSteering: false,
        supportsSessionResume: false,
        supportsMcpInjection: false,
        supportsEffortFlag: false,
        supportsApprovalHook: false
      },
      buildCommand: ({ cwd }) => ({
        command: process.execPath,
        args: ["-e", `console.log('noise-1'); console.log('noise-2'); console.log('AGENT: summary');`],
        cwd
      }),
      buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", ""], cwd }),
      healthCheck: async () => ({ ok: true, version: "test", error: null }),
      classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
      parseLine: (line, stream) => ({
        type: "run.output",
        summary: line,
        data: { stream },
        highSignal: line.startsWith("AGENT:")
      })
    };

    const messages: WsServerMessage[] = [];
    const orchestrator = new RunOrchestrator({
      repo,
      worktreeManager: new WorktreeManager(),
      dataDir,
      resolveAdapter: () => adapter,
      onBroadcast: (message) => messages.push(message)
    });

    const { task, run } = await orchestrator.startTask(ws, "emit noise and signal", "codex-cli");
    const deadline = Date.now() + 40_000;
    while (repo.getTask(task.id)?.status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const logEntries = readRunLogs(run.logPath);
    expect(logEntries.map((e) => e.line)).toEqual(["noise-1", "noise-2", "AGENT: summary"]);

    const events = repo.listEventsByTask(task.id);
    const outputEvents = events.filter((e) => e.type === "run.output");
    expect(outputEvents).toHaveLength(1);
    expect(outputEvents[0]?.payload.summary).toBe("AGENT: summary");
    expect(outputEvents[0]?.logOffset).toBeTypeOf("number");
    expect(events.some((e) => e.type === "run.started")).toBe(true);
    expect(events.some((e) => e.type === "run.exited")).toBe(true);
    expect(messages.flatMap((m) => m.kind === "run.chunk" ? [m.line] : [])).toEqual([
      "noise-1", "noise-2", "AGENT: summary"
    ]);
    expect(messages.flatMap((m) => m.kind === "event" && m.event.type === "run.output" ? [m.event.payload.summary] : []))
      .toEqual(["AGENT: summary"]);
    db.close();
  });

  it("starts a queued row once, gives parallel starts distinct ports and can stop a start in progress", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-row-"));
    tmpDirs.push(dataDir);
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
    const launched: string[] = [];
    const adapter = {
      id: "codex-cli",
      binary: process.execPath,
      capabilities: { supportsMcpInjection: false, supportsSessionResume: false },
      buildCommand: ({ cwd }: { cwd: string }) => {
        launched.push(path.basename(cwd));
        return { command: process.execPath, args: ["-e", "setTimeout(() => {}, 20000)"], cwd };
      },
      parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
    } as unknown as AdapterContract;
    const orchestrator = new RunOrchestrator({ repo, worktreeManager: new WorktreeManager(), dataDir, resolveAdapter: () => adapter });
    const row = () => repo.createTask({ workspaceId: ws.id, prompt: "p", specArtifactId: "art_x" });
    try {
      const first = row();
      const started = orchestrator.startTask(ws, "p", { taskId: first.id });
      await expect(orchestrator.startTask(ws, "p", { taskId: first.id })).rejects.toThrow(/busy/);
      const [one, other] = await Promise.all([started, orchestrator.startTask(ws, "p")]);
      expect(one.task.id).toBe(first.id);
      expect(one.task.portBase).not.toBe(other.task.portBase);
      expect(repo.listTasks()).toHaveLength(2);

      const second = row();
      const starting = orchestrator.startTask(ws, "p", { taskId: second.id });
      const stoppedStart = expect(starting).rejects.toThrow(/stopped/);
      expect(await orchestrator.stopTask(second.id)).toBe(true);
      await stoppedStart;
      expect(repo.getTask(second.id)).toMatchObject({ status: "failed", worktreePath: null, portBase: null });
      expect(repo.listTaskRuns(second.id)).toEqual([]);
      expect(fs.existsSync(path.join(dataDir, "tmp", second.id))).toBe(false);
      expect(launched).not.toContain(second.id);

      const third = row();
      expect(await orchestrator.stopTask(third.id)).toBe(true);
      expect(repo.getTask(third.id)!.status).toBe("failed");
      await expect(orchestrator.startTask(ws, "p", { taskId: third.id })).rejects.toThrow(/busy/);

      // A daemon shutdown is not a user decision: the row waits for the next daemon.
      const fourth = row();
      const interrupted = expect(orchestrator.startTask(ws, "p", { taskId: fourth.id })).rejects.toThrow(/stopped/);
      await orchestrator.stopAll();
      await interrupted;
      expect(repo.getTask(fourth.id)).toMatchObject({ status: "queued", worktreePath: null, portBase: null });
      expect(repo.listTaskRuns(fourth.id)).toEqual([]);
    } finally {
      await orchestrator.stopAll();
      db.close();
    }
  }, 30_000);

  it("reports bootstrap warnings as a task event", async () => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-warn-"));
    tmpDirs.push(dataDir);
    fs.writeFileSync(path.join(repoDir, ".acp.yaml"), JSON.stringify({ version: 1, bootstrap: { link: ["missing-dir"] } }));
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "config"], { cwd: repoDir });
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
    const messages: WsServerMessage[] = [];
    const adapter = { id: "codex-cli", binary: process.execPath, capabilities: {},
      buildCommand: ({ cwd }: { cwd: string }) => ({ command: process.execPath, args: ["-e", "setTimeout(() => {}, 20000)"], cwd })
    } as unknown as AdapterContract;
    const orchestrator = new RunOrchestrator({ repo, worktreeManager: new WorktreeManager(), dataDir,
      resolveAdapter: () => adapter, onBroadcast: (message) => messages.push(message) });
    try {
      const { task } = await orchestrator.startTask(ws, "p");
      const warning = expect.objectContaining({ type: "task.warning", payload: { summary: expect.stringContaining("missing-dir") } });
      expect(repo.listEventsByTask(task.id)).toContainEqual(warning);
      expect(messages).toContainEqual({ kind: "event", event: warning });
    } finally {
      await orchestrator.stopAll();
      db.close();
    }
  });

  it.each([
    ["a manual task is stopped", false, "stopTask", "failed"],
    ["the daemon stops during a manual start", false, "stopAll", "failed"],
    ["a DAG task is stopped", true, "stopTask", "failed"],
    ["the daemon stops during a DAG start", true, "stopAll", "queued"]
  ] as const)("ends running prepare commands with their children when %s", async (_name, dag, stop, status) => {
    const repoDir = createMockRepo();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-orch-prep-"));
    tmpDirs.push(dataDir);
    const pidFile = path.join(dataDir, "pids");
    const hang = `const child = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
      require("fs").writeFileSync(process.env.ACP_TEST_DB, "");
      require("fs").writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, process.pid + " " + child.pid);
      require("fs").renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
      setTimeout(() => {}, 60000);`;
    fs.writeFileSync(path.join(repoDir, ".acp.yaml"), JSON.stringify({ version: 1,
      bootstrap: { prepareCommands: [{ command: process.execPath, args: ["-e", hang], timeoutSec: 300 }] } }));
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "config"], { cwd: repoDir });
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main",
      acpConfig: loadAcpConfig(repoDir), allowBootstrapCommands: true });
    const messages: WsServerMessage[] = [];
    const orchestrator = new RunOrchestrator({ repo, worktreeManager: new WorktreeManager(), dataDir,
      resolveAdapter: () => ({ id: "codex-cli" }) as unknown as AdapterContract, onBroadcast: (message) => messages.push(message) });
    try {
      const taskId = dag ? repo.createTask({ workspaceId: ws.id, prompt: "p", specArtifactId: "art_x" }).id : undefined;
      const start = expect(orchestrator.startTask(ws, "p", { taskId })).rejects.toMatchObject({ code: "STOPPED" });
      await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 20_000, interval: 25 });
      const [task] = repo.listTasks();
      const pids = fs.readFileSync(pidFile, "utf8").split(" ").map(Number);
      const stoppedAt = Date.now();
      // The user can only stop what the app shows.
      if (!dag) expect(messages).toContainEqual({ kind: "task.updated", task: expect.objectContaining({ id: task!.id, status: "queued" }) });
      if (stop === "stopTask") expect(await orchestrator.stopTask(task!.id)).toBe(true);
      else await orchestrator.stopAll();
      await start;
      expect(await survivors(pids, stoppedAt)).toEqual([]);
      expect(repo.getTask(task!.id)).toMatchObject({ status, worktreePath: null, portBase: null });
      expect(repo.listTaskRuns(task!.id)).toEqual([]);
      expect(fs.existsSync(path.join(dataDir, "tmp", task!.id))).toBe(false);
    } finally {
      await orchestrator.stopAll();
      db.close();
    }
  }, 40_000);
});
