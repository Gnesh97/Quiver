// Shared by the merge-queue test files, which are split so that they run in parallel.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadAcpConfig, WorktreeManager } from "@acp/core";
import type { AdapterContract, Task } from "@acp/shared";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { Checkpoints } from "./checkpoints.js";
import { MergeQueue } from "./merge-queue.js";
import type { Playbooks } from "./playbooks.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import type { VerificationGate } from "./verification-gate.js";
import { copyTemplateRepo } from "./test-git-template.js";

const cleanups: Array<() => Promise<void> | void> = [];

export async function cleanup(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

export const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });

interface SetupOptions {
  /** Node source of the project's test command; null configures no command. Receives the temp dir. */
  verify?: ((dir: string) => string) | null;
  gate?: VerificationGate["run"];
  approved?: boolean;
  bootstrap?: { link?: string[]; copy?: string[] };
  denyPaths?: string[];
  envTemplate?: string;
  maxLeftoverBytes?: number;
  landWarningMs?: number;
  /** Node source of the fake agent, instead of the one that resolves the README conflict. */
  agent?: (dir: string) => string;
  snapshotTimeoutMs?: number;
  playbooks?: Playbooks;
  withCheckpoints?: boolean;
}

export async function setup({ verify = () => "", gate, approved = true, bootstrap = {}, denyPaths = [], envTemplate, maxLeftoverBytes, landWarningMs, agent, snapshotTimeoutMs, playbooks, withCheckpoints = false }: SetupOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-merge-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  const test = verify ? [{ command: process.execPath, args: ["-e", verify(dir)] }] : [];
  const acpYaml = JSON.stringify({ version: 1, bootstrap, env: { denyPaths, template: envTemplate ?? null }, verify: { test } });
  const canTemplate = verify === null || verify("__A__") === verify("__B__");
  if (canTemplate) {
    copyTemplateRepo(root, { files: { "README.md": "init\n", ".acp.yaml": acpYaml }, hooksPathLocal: true });
  } else {
    fs.mkdirSync(root);
    git(root, "init", "-b", "main");
    // Write local config directly instead of spawning four git config processes.
    // A global hooksPath of the developer must not replace the hooks under test.
    fs.appendFileSync(path.join(root, ".git", "config"),
      `[user]\n\temail = t@example.com\n\tname = T\n[core]\n\tautocrlf = false\n\thooksPath = ${path.join(root, ".git", "hooks").replace(/\\/g, "/")}\n`);
    fs.writeFileSync(path.join(root, "README.md"), "init\n");
    fs.writeFileSync(path.join(root, ".acp.yaml"), acpYaml);
    git(root, "add", ".");
    git(root, "commit", "-m", "init");
  }

  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  cleanups.push(() => void db.close());
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({
    name: "demo", rootPath: root, mainBranch: "main", acpConfig: loadAcpConfig(root), allowBootstrapCommands: approved
  });

  const prompts: string[] = [];
  // Records the README it was started with, then resolves the conflict.
  const seenFile = path.join(dir, "seen.txt");
  const adapter = {
    id: "codex-cli", binary: process.execPath,
    capabilities: { supportsJsonStream: false, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false },
    buildCommand: ({ cwd, prompt }: { cwd: string; prompt: string }) => {
      prompts.push(prompt);
      if (agent) return { command: process.execPath, cwd, args: ["-e", agent(dir)] };
      return { command: process.execPath, cwd, args: ["-e", `const fs = require("fs");
        fs.copyFileSync("README.md", ${JSON.stringify(seenFile)});
        fs.writeFileSync("README.md", "a and b\\n");`] };
    },
    classifyError: (text: string) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;
  const settled: string[] = [];
  const worktreeManager = new WorktreeManager(undefined, landWarningMs);
  const store = new CheckpointStore(db);
  const checkpoints = new Checkpoints({ store, timeoutMs: snapshotTimeoutMs });
  const orchestrator = new RunOrchestrator({
    repo, worktreeManager, dataDir, resolveAdapter: () => adapter, checkpoints: withCheckpoints ? checkpoints : undefined,
    onTaskSettled: (task) => settled.push(`${task.id}:${task.status}`),
    verificationGate: {
      run: gate ?? (async () => ({ checks: [], audit: null, riskyFiles: [], diffLineCount: 0 }))
    } as VerificationGate
  });
  const queue = new MergeQueue({ repo, orchestrator, worktreeManager, dataDir, maxLeftoverBytes, playbooks });
  cleanups.push(async () => { await Promise.all([queue.stop(), orchestrator.stopAll()]); });

  let port = 50_000;
  const task = async (files: Record<string, string>): Promise<Task> => {
    const { id } = repo.createTask({ workspaceId: workspace.id, prompt: "do it" });
    const { worktreePath, branchName } = await worktreeManager.createWorktree({
      repoPath: root, baseBranch: "main", taskId: id, worktreeRoot: path.join(dataDir, "worktrees", workspace.id)
    });
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(worktreePath, rel), text);
    repo.setTaskWorktree(id, worktreePath, branchName);
    repo.setTaskPortBase(id, port += 10);
    return repo.updateTaskStatus(id, "ready_to_merge")!;
  };
  const mainFiles = () => git(root, "ls-tree", "-r", "--name-only", "main").trim().split("\n");
  const mainHead = () => git(root, "rev-parse", "main").trim();
  const land = async (t: Task) => { queue.enqueue(t.id); await queue.whenIdle(workspace.id); };
  const waitForStatus = (t: Task, status: string) =>
    vi.waitFor(() => expect(repo.getTask(t.id)!.status).toBe(status), { timeout: 40_000, interval: 20 });
  return { repo, store, checkpoints, queue, workspace, orchestrator, worktreeManager, dir, dataDir, root, settled, prompts, seenFile, task, mainFiles, mainHead, land, waitForStatus };
}

/** Two tasks edit the same line; the second is in the inbox. */
export async function setupConflict() {
  const h = await setup();
  const a = await h.task({ "README.md": "a\n" });
  const b = await h.task({ "README.md": "b\n" });
  h.queue.enqueue(a.id); h.queue.enqueue(b.id);
  await h.queue.whenIdle(h.workspace.id);
  return { ...h, b, item: h.repo.listInboxItems({ taskId: b.id })[0]! };
}
