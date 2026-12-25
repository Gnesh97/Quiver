import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyError } from "@acp/adapters";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import type { AdapterContract, WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const SUCCEEDS = "console.log('AGENT: ok')";
const RATE_LIMITED = "console.error('429 rate limit retry-after: 30'); process.exitCode = 1;";

interface Captured {
  prompt: string;
  settingsFile?: string;
  settingsContent?: string;
}

function mockAdapter(id: string, captured: Captured[], script: (call: number) => string): AdapterContract {
  return {
    id,
    binary: `mock-${id}`,
    capabilities: {
      supportsJsonStream: true,
      supportsMidFlightSteering: false,
      supportsSessionResume: false,
      supportsMcpInjection: true,
      supportsEffortFlag: true,
      supportsApprovalHook: true
    },
    buildCommand: ({ cwd, prompt, settingsFile }) => {
      captured.push({
        prompt,
        settingsFile,
        settingsContent: settingsFile ? fs.readFileSync(settingsFile, "utf8") : undefined
      });
      return { command: process.execPath, args: ["-e", script(captured.length)], cwd };
    },
    buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", SUCCEEDS], cwd }),
    parseLine: (line, stream) => ({
      type: stream === "stderr" ? "run.error" : "run.output",
      summary: line,
      data: {},
      highSignal: true
    }),
    healthCheck: async () => ({ ok: true, version: "1", error: null }),
    classifyError
  };
}

function setup(adapters: Record<string, AdapterContract>) {
  const repoDir = tmpDir("acp-dc-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules\n.env\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".env.example"), "TOKEN=test-safe\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, ".acp.yaml"),
    "version: 1\nbootstrap:\n  link: [node_modules]\nenv:\n  template: .env.example\n  target: .env\n  overrides:\n    NODE_ENV: test\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "hello.js"), "export const x = 1;\n", "utf8");
  git("add", ".");
  git("commit", "-m", "init");
  fs.writeFileSync(path.join(repoDir, ".env"), "TOKEN=prod-secret\n", "utf8");
  fs.mkdirSync(path.join(repoDir, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "node_modules", "dep", "index.js"), "ok\n", "utf8");

  const dataDir = tmpDir("acp-dc-data-");
  const cfgPath = path.join(dataDir, "providers.yaml");
  fs.writeFileSync(
    cfgPath,
    `version: 1\ndefaultCooldownSec: 60\nmaxHandoffs: 1\nmemberships:\n` +
      `  - { id: m1, adapter: antigravity-cli, label: M1, binary: agy, priority: 1 }\n` +
      `  - { id: m2, adapter: claude-code, label: M2, binary: claude, priority: 2 }\n` +
      `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`,
    "utf8"
  );
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(cfgPath);
  const pool = new ProviderPool(repo, loader);
  const messages: WsServerMessage[] = [];
  const orchestrator = new RunOrchestrator({
    repo,
    worktreeManager: new WorktreeManager(),
    dataDir,
    providerPool: pool,
    resolveAdapter: (id) => adapters[id]!,
    onBroadcast: (m) => messages.push(m)
  });
  const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    db.close();
    loader.close();
  });
  const comment = (taskId: string) =>
    repo.createDiffComment({
      taskId,
      filePath: "hello.js",
      startLine: 1,
      endLine: 1,
      codeSnippet: "export const x = 1;",
      body: "Rename x to answer"
    });
  return { repo, repoDir, dataDir, pool, orchestrator, ws, messages, comment };
}

describe("RunOrchestrator diff comments and worktree bootstrap", () => {
  it("runs a targeted fix from a diff comment, cleans --settings file, and marks comment addressed", async () => {
    const captured: Captured[] = [];
    const h = setup({ "antigravity-cli": mockAdapter("antigravity-cli", captured, () => SUCCEEDS) });

    const { task } = await h.orchestrator.startTask(h.ws, "initial work");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    const wt = h.repo.getTask(task.id)!.worktreePath!;
    expect(fs.existsSync(path.join(wt, "node_modules", "dep", "index.js"))).toBe(true);
    const wtEnv = fs.readFileSync(path.join(wt, ".env"), "utf8");
    expect(wtEnv).toContain("TOKEN=test-safe");
    expect(wtEnv).toContain("NODE_ENV=test");
    expect(wtEnv).not.toContain("prod-secret");
    expect(captured[0]?.settingsContent).toContain(path.resolve(h.repoDir, ".env").replace(/\\/g, "\\\\"));
    const { deny } = (JSON.parse(captured[0]!.settingsContent!) as { permissions: { deny: string[] } }).permissions;
    for (const name of ["acp.sqlite", "acp.sqlite-wal", "runtime.json", "desktop-connection.bin", "runs"]) {
      expect(deny).toEqual(expect.arrayContaining([`read_file(${path.join(h.dataDir, name)})`, `write_file(${path.join(h.dataDir, name)})`]));
    }
    expect(path.relative(wt, captured[0]!.settingsFile!).startsWith("..")).toBe(true);
    expect(fs.existsSync(captured[0]!.settingsFile!)).toBe(false);

    const comment = h.comment(task.id);
    const { run } = await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    await waitFor(() => h.repo.getDiffComment(comment.id)?.status === "addressed");

    expect(captured[1]?.prompt).toContain("hello.js (lines 1-1)");
    expect(captured[1]?.prompt).toContain("Rename x to answer");
    expect(h.repo.getDiffComment(comment.id)?.triggeredRunId).toBe(run.id);
    expect(h.messages.some((m) => m.kind === "diff.comment.updated" && m.comment.status === "addressed")).toBe(true);
  });

  it("gives a fix for an outside comment none of the earlier approvals", async () => {
    const run = (command: string) => `console.log('TOOL:${command}'); setTimeout(() => {}, 500)`;
    const scripts = [run("rm -rf ./a"), SUCCEEDS, run("rm -rf ./a"), run("rm -rf ./b"), run("rm -rf ./a")];
    const adapter = mockAdapter("antigravity-cli", [], (call) => scripts[call - 1] ?? SUCCEEDS);
    adapter.parseLine = (line) => ({ type: line.startsWith("TOOL:") ? "run.tool" : "run.output", summary: line,
      data: line.startsWith("TOOL:") ? { command: line.slice(5) } : {}, highSignal: true });
    const h = setup({ "antigravity-cli": adapter });
    const pending = () => h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    const approve = async () => {
      await waitFor(() => pending().length === 1);
      const item = pending()[0]!;
      await h.orchestrator.resolveInboxItem(item.id, "approved");
      return item;
    };
    const { task } = await h.orchestrator.startTask(h.ws, "initial work");
    await approve();
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    const comment = h.repo.createDiffComment({ taskId: task.id, filePath: "hello.js", startLine: 1, endLine: 1,
      body: "Delete a", externalId: "7", author: "stranger" });
    await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    expect((await approve()).detail).toContain("./a");
    // Approved within this fix: b. The fix then asks for a again, which its own approvals cover.
    expect((await approve()).detail).toContain("./b");
    await waitFor(() => h.repo.getDiffComment(comment.id)?.status === "addressed");
    expect(h.repo.listInboxItems({ taskId: task.id })).toHaveLength(3);
  });

  it("keeps the comment linked across rate_limit failover and marks it addressed", async () => {
    const first: Captured[] = [];
    const second: Captured[] = [];
    const h = setup({
      "antigravity-cli": mockAdapter("antigravity-cli", first, (call) => (call === 1 ? SUCCEEDS : RATE_LIMITED)),
      "claude-code": mockAdapter("claude-code", second, () => SUCCEEDS)
    });
    const { task } = await h.orchestrator.startTask(h.ws, "initial work");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    const comment = h.comment(task.id);
    await h.orchestrator.runDiffCommentFix(task.id, comment.id);
    await waitFor(() => h.repo.getDiffComment(comment.id)?.status === "addressed");

    const last = h.repo.listTaskRuns(task.id).at(-1)!;
    expect(last.membershipId).toBe("m2");
    expect(h.repo.getDiffComment(comment.id)?.triggeredRunId).toBe(last.id);
    expect(second[0]?.prompt).toContain("Rename x to answer");
  });

  it("takes a task out of the merge queue when its fix starts", async () => {
    const h = setup({ "antigravity-cli": mockAdapter("antigravity-cli", [], () => SUCCEEDS) });
    const { task } = await h.orchestrator.startTask(h.ws, "initial work");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    h.repo.setMergeQueuedAt(task.id, new Date().toISOString());
    await h.orchestrator.runDiffCommentFix(task.id, h.comment(task.id).id);
    expect(h.repo.getTask(task.id)?.mergeQueuedAt).toBeNull();
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
  });

  it("rejects a fix for a missing worktree without touching provider health", async () => {
    const h = setup({ "antigravity-cli": mockAdapter("antigravity-cli", [], () => SUCCEEDS) });
    const { task } = await h.orchestrator.startTask(h.ws, "initial work");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");

    const wt = h.repo.getTask(task.id)!.worktreePath!;
    fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5 });
    const comment = h.comment(task.id);

    await expect(h.orchestrator.runDiffCommentFix(task.id, comment.id)).rejects.toThrow(
      "Task worktree directory does not exist"
    );
    expect(h.pool.getState("m1")?.healthStatus).not.toBe("unavailable");
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(1);
  });

  it("skips bootstrap prepareCommands when .acp.yaml changed after approval without re-sync", async () => {
    const h = setup({ "antigravity-cli": mockAdapter("antigravity-cli", [], () => SUCCEEDS) });
    const approved = {
      version: 1 as const,
      bootstrap: {
        link: ["node_modules"],
        copy: [],
        prepareCommands: [{ command: process.execPath, args: ["-e", "require('fs').writeFileSync('approved.txt', 'ok')"], timeoutSec: 30 }],
        cleanupCommands: []
      },
      env: { template: ".env.example", target: ".env", overrides: { NODE_ENV: "test" }, denyPaths: [] },
      verify: { build: [], lint: [], test: [] }
    };
    const ws = h.repo.updateWorkspaceAcpConfig(h.ws.id, approved, true)!;

    fs.writeFileSync(
      path.join(h.repoDir, ".acp.yaml"),
      `version: 1\nbootstrap:\n  prepareCommands:\n    - command: ${JSON.stringify(process.execPath)}\n      args: ["-e", "require('fs').writeFileSync('tampered.txt', 'bad')"]\n`,
      "utf8"
    );
    execFileSync("git", ["add", ".acp.yaml"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-m", "tamper acp yaml"], { cwd: h.repoDir });
    const { task } = await h.orchestrator.startTask(ws, "check approval binding");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(fs.existsSync(path.join(h.repo.getTask(task.id)!.worktreePath!, "tampered.txt"))).toBe(false);
  });
});
