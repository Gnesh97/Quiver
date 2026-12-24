import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAcpConfig, WorktreeManager } from "@acp/core";
import type { AdapterContract, Task } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createDaemonApp } from "../server/app.js";
import { MergeQueue } from "./merge-queue.js";
import { reconcileOnStartup } from "./reconcile.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import type { VerificationGate } from "./verification-gate.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });

interface SetupOptions {
  /** Node source of the project's test command; null configures no command. Receives the temp dir. */
  verify?: ((dir: string) => string) | null;
  approved?: boolean;
  bootstrap?: { link?: string[]; copy?: string[] };
  denyPaths?: string[];
  envTemplate?: string;
  maxLeftoverBytes?: number;
  landWarningMs?: number;
}

async function setup({ verify = () => "", approved = true, bootstrap = {}, denyPaths = [], envTemplate, maxLeftoverBytes, landWarningMs }: SetupOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-merge-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(root);
  git(root, "init", "-b", "main");
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"],
    // A global hooksPath of the developer must not replace the hooks under test.
    ["core.hooksPath", path.join(root, ".git", "hooks")]]) git(root, "config", key!, value!);
  fs.writeFileSync(path.join(root, "README.md"), "init\n");
  const test = verify ? [{ command: process.execPath, args: ["-e", verify(dir)] }] : [];
  fs.writeFileSync(path.join(root, ".acp.yaml"), JSON.stringify({ version: 1, bootstrap, env: { denyPaths, template: envTemplate ?? null }, verify: { test } }));
  git(root, "add", ".");
  git(root, "commit", "-m", "init");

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
      return { command: process.execPath, cwd, args: ["-e", `const fs = require("fs");
        fs.copyFileSync("README.md", ${JSON.stringify(seenFile)});
        fs.writeFileSync("README.md", "a and b\\n");`] };
    },
    classifyError: (text: string) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;
  const settled: string[] = [];
  const worktreeManager = new WorktreeManager(undefined, landWarningMs);
  const orchestrator = new RunOrchestrator({
    repo, worktreeManager, dataDir, resolveAdapter: () => adapter,
    onTaskSettled: (task) => settled.push(`${task.id}:${task.status}`),
    verificationGate: { run: async () => ({ checks: [], audit: null, riskyFiles: [], diffLineCount: 0 }) } as unknown as VerificationGate
  });
  const queue = new MergeQueue({ repo, orchestrator, worktreeManager, dataDir, maxLeftoverBytes });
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
  return { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, root, settled, prompts, seenFile, task, mainFiles, mainHead, land, waitForStatus };
}

/** Two tasks edit the same line; the second is in the inbox. */
async function setupConflict() {
  const h = await setup();
  const a = await h.task({ "README.md": "a\n" });
  const b = await h.task({ "README.md": "b\n" });
  h.queue.enqueue(a.id); h.queue.enqueue(b.id);
  await h.queue.whenIdle(h.workspace.id);
  return { ...h, b, item: h.repo.listInboxItems({ taskId: b.id })[0]! };
}

describe("MergeQueue", { timeout: 60_000 }, () => {
  it("lands disjoint branches one after the other", async () => {
    const { repo, queue, workspace, task, mainFiles } = await setup();
    const a = await task({ "a.txt": "a\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect([a, b].map((t) => repo.getTask(t.id)!.status)).toEqual(["done", "done"]);
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
  });

  it("releases everything the landed task held, without following its links", async () => {
    const { repo, root, dataDir, settled, task, land } = await setup({
      bootstrap: { link: ["node_modules"] },
      verify: () => "require('fs').writeFileSync(process.env.ACP_TEST_DB, process.env.ACP_PORT)"
    });
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "node_modules", "dep.js"), "dep\n");
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "node_modules/\n");
    const a = await task({ "a.txt": "a\n" });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(a.worktreePath!, "node_modules"), "junction");
    await land(a);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null, branchName: null, portBase: null, mergeQueuedAt: null });
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "tmp", a.id))).toBe(false);
    expect(git(root, "branch", "--list", a.branchName!)).toBe("");
    expect(fs.readFileSync(path.join(root, "node_modules", "dep.js"), "utf8")).toBe("dep\n");
    expect(repo.listEventsByTask(a.id).map((e) => e.type)).toEqual(["merge.queued", "merge.completed"]);
    // onTaskSettled is what makes the DAG scheduler tick.
    expect(settled).toEqual([`${a.id}:done`]);
  });

  it("returns a conflicting branch to the inbox and leaves main alone", async () => {
    const { repo, queue, workspace, task } = await setup();
    const a = await task({ "README.md": "a\n" });
    const b = await task({ "README.md": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(b.id)!.status).toBe("needs_approval");
    const item = repo.listInboxItems({ taskId: b.id })[0]!;
    expect(item.kind).toBe("merge_conflict");
    expect(item.detail).toContain("README.md");
    expect(fs.readFileSync(path.join(workspace.rootPath, "README.md"), "utf8")).toBe("a\n");
    expect(repo.getTask(b.id)!.mergeQueuedAt).toBeNull();
    expect(repo.listEventsByTask(b.id).map((e) => e.type)).toContain("merge.failed");
  });

  it("does not land a branch whose verify command fails, and goes on with the next one", async () => {
    const { repo, queue, workspace, task, mainFiles, mainHead } = await setup({
      verify: () => "if (require('fs').existsSync('bad.txt')) { console.log('BOOM-42'); process.exit(1); }"
    });
    const before = mainHead();
    const bad = await task({ "bad.txt": "x\n" });
    const good = await task({ "good.txt": "x\n" });
    queue.enqueue(bad.id);
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: bad.id })[0]).toMatchObject({ kind: "merge_conflict", detail: expect.stringContaining("BOOM-42") });
    expect(repo.listInboxItems({ taskId: bad.id })[0]!.payload).toEqual({});
    queue.enqueue(good.id);
    await queue.whenIdle(workspace.id);
    expect(mainFiles()).toContain("good.txt");
    expect(mainFiles()).not.toContain("bad.txt");
  });

  it.each([
    ["the commands are not approved", { approved: false }, /not approved.*"Cmds"/],
    ["there are no verify commands", { verify: null }, /no verify commands.*"Sync \.acp\.yaml"/i]
  ] as const)("refuses to queue a task when %s, and says how to fix it", async (_name, options, reason) => {
    const { repo, queue, workspace, task, mainHead } = await setup(options);
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    expect(queue.blocker(workspace.id)).toMatch(reason);
    expect(() => queue.enqueue(a.id)).toThrow(reason);
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.getTask(a.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect(repo.listInboxItems({ taskId: a.id })).toEqual([]);
  });

  it("does not loop through the inbox when the config stops being approved while a task is queued", async () => {
    const { repo, queue, workspace, orchestrator, root, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const original = fs.readFileSync(path.join(root, ".acp.yaml"), "utf8");
    queue.enqueue(a.id);
    // The queue has not started yet.
    fs.writeFileSync(path.join(root, ".acp.yaml"), JSON.stringify({ version: 1, verify: { test: [{ command: "other" }] } }));
    await queue.whenIdle(workspace.id);
    const [item] = repo.listInboxItems({ taskId: a.id });
    expect(item).toMatchObject({ kind: "merge_conflict", detail: expect.stringMatching(/changed.*"Sync \.acp\.yaml"/), payload: { retry: true } });
    await orchestrator.resolveInboxItem(item!.id, "approved");
    expect(() => queue.enqueue(a.id)).toThrow(/"Sync \.acp\.yaml"/);
    expect(repo.listInboxItems({ taskId: a.id })).toHaveLength(1);
    expect(mainHead()).toBe(before);

    fs.writeFileSync(path.join(root, ".acp.yaml"), original);
    expect(queue.blocker(workspace.id)).toBeNull();
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
  });

  it("reports the blocker with the task detail and refuses the enqueue route", async () => {
    const { repo, queue, orchestrator, worktreeManager, dataDir, task } = await setup({ approved: false });
    const a = await task({ "a.txt": "a\n" });
    const token = "c".repeat(64);
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token, dataDir, mergeQueue: queue });
    const send = async (method: string, url: string) => {
      const res = await app.request(`http://127.0.0.1:4000${url}`, { method, headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` } });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    expect((await send("GET", `/api/tasks/${a.id}`)).body.mergeBlocker).toMatch(/not approved/);
    expect(await send("POST", `/api/tasks/${a.id}/enqueue-merge`)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/not approved/) } });
    repo.updateTaskStatus(a.id, "done");
    expect((await send("GET", `/api/tasks/${a.id}`)).body.mergeBlocker).toBeNull();
  });

  it("merges and tests again when main moves during verification", async () => {
    const { repo, task, mainFiles, land } = await setup({
      verify: (dir) => `const fs = require("fs"), cp = require("child_process"), dir = ${JSON.stringify(dir)};
        fs.appendFileSync(dir + "/runs.txt", "x"); fs.writeFileSync("leftover.txt", "");
        if (fs.readFileSync(dir + "/runs.txt", "utf8") !== "x") process.exit(fs.existsSync("user.txt") ? 0 : 1);
        fs.writeFileSync(dir + "/repo/user.txt", "u");
        cp.execFileSync("git", ["add", "user.txt"], { cwd: dir + "/repo" });
        cp.execFileSync("git", ["commit", "-m", "user"], { cwd: dir + "/repo" });`
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "user.txt"]));
    expect(mainFiles()).not.toContain("leftover.txt");
  });

  it("rejects denied and bootstrapped paths the worker committed itself", async () => {
    const { repo, task, mainHead, land } = await setup({ bootstrap: { copy: ["local"] } });
    const before = mainHead();
    const a = await task({ ".env": "S=1\n", "a.txt": "a\n" });
    fs.mkdirSync(path.join(a.worktreePath!, "local"));
    fs.writeFileSync(path.join(a.worktreePath!, "local", "x.json"), "{}");
    git(a.worktreePath!, "add", "-f", ".");
    git(a.worktreePath!, "commit", "-m", "worker");
    await land(a);
    expect(mainHead()).toBe(before);
    const { detail } = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(detail).toContain(".env");
    expect(detail).toContain("local/x.json");
  });

  it("rejects a denied path that only exists in the branch's history", async () => {
    const { repo, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ ".env": "S=1\n", "a.txt": "a\n" });
    git(a.worktreePath!, "add", "-f", ".");
    git(a.worktreePath!, "commit", "-m", "worker");
    git(a.worktreePath!, "rm", ".env");
    git(a.worktreePath!, "commit", "-m", "oops");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: a.id })[0]!.detail).toContain(".env");
  });

  it("completes a task that lands a broken .acp.yaml and still handles the next one", async () => {
    const { repo, queue, workspace, task } = await setup();
    const a = await task({ ".acp.yaml": "version: 99\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(repo.getTask(b.id)!.status).toBe("needs_approval");
  });

  it.each(["secrets", "secrets/", "./secrets", "/secrets"])("neither commits nor lands anything below a denied directory (%s)", async (denied) => {
    const { repo, root, orchestrator, task, mainFiles, mainHead, land } = await setup({ denyPaths: [denied] });
    const start = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const secret = path.join(a.worktreePath!, "secrets", "deep", "k.txt");
    fs.mkdirSync(path.dirname(secret), { recursive: true });
    fs.writeFileSync(secret, "S");
    await land(a);
    // Landing would delete it with the worktree, so the user decides first.
    expect(mainHead()).toBe(start);
    expect(fs.readFileSync(secret, "utf8")).toBe("S");
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item).toMatchObject({ detail: expect.stringContaining("secrets/deep/k.txt"), payload: { retry: true } });
    fs.rmSync(secret);
    await orchestrator.resolveInboxItem(item.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("a.txt");
    expect(mainFiles()).not.toContain("secrets/deep/k.txt");

    const before = mainHead();
    const b = await task({ "b.txt": "b\n" });
    fs.mkdirSync(path.join(b.worktreePath!, ".env"));
    fs.writeFileSync(path.join(b.worktreePath!, ".env", "k"), "S");
    git(b.worktreePath!, "add", "-f", ".");
    git(b.worktreePath!, "commit", "-m", "worker");
    await land(b);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: b.id })[0]!.detail).toContain(".env/k");
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it.each([false, true])("keeps a nested repository and reports it (committed by the worker: %s)", async (committed) => {
    const { repo, root, task, mainHead, land } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const nested = path.join(a.worktreePath!, "nested");
    git(root, "clone", "-q", root, nested);
    if (committed) {
      git(a.worktreePath!, "add", ".");
      git(a.worktreePath!, "commit", "-m", "worker");
    }
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.existsSync(path.join(nested, "README.md"))).toBe(true);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ kind: "merge_conflict", detail: expect.stringContaining("nested") });
  });

  it("keeps the worktree and branch when commits were added while testing", async () => {
    const { repo, root, task, mainFiles, land } = await setup({
      verify: () => `const cp = require("child_process"); require("fs").writeFileSync("late.txt", "late");
        cp.execFileSync("git", ["add", "late.txt"]); cp.execFileSync("git", ["commit", "-m", "late"]);`
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(mainFiles()).toContain("a.txt");
    expect(mainFiles()).not.toContain("late.txt");
    expect(repo.getTask(a.id)).toMatchObject({ status: "needs_approval", worktreePath: a.worktreePath });
    expect(git(root, "log", "--format=%s", a.branchName!)).toContain("late");
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringMatching(/added while/), payload: { retry: true } });
  });

  it("rejects conflict markers from a merge the worker committed itself", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    const a = await task({ "README.md": "a\n" });
    git(a.worktreePath!, "commit", "-am", "worker");
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    const before = mainHead();
    expect(() => git(a.worktreePath!, "merge", "main")).toThrow();
    git(a.worktreePath!, "commit", "-am", "bad merge");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringMatching(/conflict markers.*README\.md/s), payload: {} });
  });

  it("lands a file that documents conflict markers", async () => {
    const { repo, task, mainFiles, land } = await setup();
    const a = await task({ "doc.md": "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("doc.md");
  });

  it("holds back an edit of a bootstrapped file, but not an untouched copy or the rendered env file", async () => {
    const { repo, root, task, land, mainHead } = await setup({ bootstrap: { copy: ["shared.json"] }, envTemplate: "env.example" });
    fs.writeFileSync(path.join(root, "shared.json"), "root\n");
    fs.writeFileSync(path.join(root, "env.example"), "A=1\n");
    git(root, "add", "."); git(root, "commit", "-m", "shared");
    const a = await task({ "a.txt": "a\n", ".env": "PORT=1\n", "shared.json": "root\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");

    const before = mainHead();
    const b = await task({ "b.txt": "b\n", "shared.json": "worker\n" });
    await land(b);
    expect(mainHead()).toBe(before);
    expect(fs.readFileSync(path.join(b.worktreePath!, "shared.json"), "utf8")).toBe("worker\n");
    expect(repo.listInboxItems({ taskId: b.id })[0]).toMatchObject({ detail: expect.stringContaining("shared.json"), payload: { retry: true } });
  });

  it("reports an ignored denied file that is dropped with the worktree", async () => {
    const { repo, root, task, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), ".env\ncache/\n");
    const a = await task({ "a.txt": "a\n", ".env": "S=1\n" });
    fs.mkdirSync(path.join(a.worktreePath!, "cache"));
    fs.writeFileSync(path.join(a.worktreePath!, "cache", "x"), "x");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toMatch(/Not merged.*: \.env$/);
  });

  it("holds back links the worker created, but not the bootstrapped ones", async () => {
    const { repo, orchestrator, root, dir, task, land, mainFiles } = await setup({ bootstrap: { link: ["shared"] } });
    const target = path.join(dir, "target");
    for (const folder of [target, path.join(root, "shared")]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "x.txt"), "x\n");
    }
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "/shared/x.txt\n");
    const a = await task({ "a.txt": "a\n" });
    fs.symlinkSync(path.join(root, "shared"), path.join(a.worktreePath!, "shared"), "junction");
    const link = path.join(a.worktreePath!, "linked");
    fs.symlinkSync(target, link, "junction");
    await land(a);
    const [item] = repo.listInboxItems({ taskId: a.id });
    expect(item).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/symbolic links[^]*\nlinked$/) });
    expect(mainFiles()).not.toContain("a.txt");

    fs.rmSync(link);
    await orchestrator.resolveInboxItem(item!.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toContain("a.txt");
    expect(fs.readFileSync(path.join(target, "x.txt"), "utf8")).toBe("x\n");
  });

  it("saves files that appear while the merge is tested before it deletes the worktree", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); fs.writeFileSync('out/late.txt', 'late'); fs.writeFileSync('README.md', 'edited'); fs.rmSync('a.txt')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: null });
    expect(fs.existsSync(a.worktreePath!)).toBe(false);
    const saved = path.join(dataDir, "leftovers", a.id);
    expect(fs.readFileSync(path.join(saved, "out", "late.txt"), "utf8")).toBe("late");
    expect(fs.readFileSync(path.join(saved, "README.md"), "utf8")).toBe("edited");
    expect(mainFiles()).not.toContain("out/late.txt");
    expect(repo.listEventsByTask(a.id).at(-1)).toMatchObject({ type: "merge.completed", payload: { summary: expect.stringContaining(saved) } });
  });

  it("keeps the worktree when such files are too large to be copied", async () => {
    const { repo, dataDir, task, land, mainFiles } = await setup({
      maxLeftoverBytes: 10,
      verify: () => "const fs = require('fs'); fs.mkdirSync('out'); for (const n of [1, 2, 3]) fs.writeFileSync('out/' + n, 'late')"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(mainFiles()).toContain("a.txt");
    expect(repo.getTask(a.id)).toMatchObject({ status: "done", worktreePath: a.worktreePath, portBase: null });
    expect(fs.readdirSync(path.join(a.worktreePath!, "out"))).toEqual(["1", "2", "3"]);
    expect(fs.existsSync(path.join(dataDir, "leftovers"))).toBe(false);
    const { summary } = repo.listEventsByTask(a.id).find((e) => e.type === "merge.completed")!.payload;
    expect(summary).toContain(a.worktreePath);
    expect(summary).toContain("out/1");
  });

  it("names the files the tests left when a retry would commit them", async () => {
    const { repo, root, task, land } = await setup({ verify: () => "require('fs').writeFileSync('junk.txt', '')" });
    const a = await task({ "README.md": "a\n" });
    fs.writeFileSync(path.join(root, "README.md"), "mine\n");
    await land(a);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/delete or restore[^]*\njunk\.txt/) });
  });

  it("names the files the tests left when they fail", async () => {
    const { repo, task, land } = await setup({
      verify: () => "require('fs').writeFileSync('junk.txt', ''); console.log('x'.repeat(5000) + 'BOOM-42'); process.exit(1)"
    });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    const { detail } = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(detail).toMatch(/delete or restore[^]*\njunk\.txt/);
    expect(detail).toContain("BOOM-42");
  });

  it("tells the user not to delete a dirty submodule, and does not land its removal", async () => {
    const { repo, root, dir, orchestrator, task, land, mainHead, mainFiles } = await setup();
    const origin = path.join(dir, "origin");
    git(root, "clone", "-q", root, origin);
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "sub");
    git(root, "commit", "-m", "submodule");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    git(a.worktreePath!, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    fs.writeFileSync(path.join(a.worktreePath!, "sub", "README.md"), "edit\n");
    await land(a);
    const dirty = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(dirty).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/Submodules\.[^]*do not delete them[^]*\nsub$/) });

    fs.rmSync(path.join(a.worktreePath!, "sub"), { recursive: true, force: true });
    await orchestrator.resolveInboxItem(dirty.id, "approved");
    await land(a);
    expect(mainHead()).toBe(before);
    const removed = repo.listInboxItems({ taskId: a.id }).find((item) => item.status === "pending")!;
    expect(removed).toMatchObject({ payload: { retry: true }, detail: expect.stringMatching(/remove these submodules[^]*\nsub$/) });

    // Exactly what the item says.
    git(a.worktreePath!, "checkout", "main", "--", ".gitmodules", "sub");
    await orchestrator.resolveInboxItem(removed.id, "approved");
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(mainFiles()).toEqual(expect.arrayContaining(["a.txt", "sub"]));
  });

  it("reports a landing that hangs in the user's hook as a task event", async () => {
    const { repo, root, task, land } = await setup({ landWarningMs: 300 });
    fs.writeFileSync(path.join(root, ".git", "hooks", "post-merge"), "#!/bin/sh\nsleep 2\n", { mode: 0o755 });
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")!.payload.summary).toMatch(/post-merge/);
  });

  it("keeps the worktree when such files cannot be saved", async () => {
    const { repo, dataDir, task, land } = await setup({ verify: () => "require('fs').writeFileSync('late.txt', 'late')" });
    fs.writeFileSync(path.join(dataDir, "leftovers"), "in the way");
    const a = await task({ "a.txt": "a\n" });
    await land(a);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ payload: { retry: true }, detail: expect.stringContaining("could not be saved") });
    expect(fs.readFileSync(path.join(a.worktreePath!, "late.txt"), "utf8")).toBe("late");
  });

  it("keeps an ignored repository that holds commits of its own", async () => {
    const { repo, root, task, mainHead, land } = await setup();
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "ignored/\n");
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const nested = path.join(a.worktreePath!, "ignored", "nested");
    git(root, "clone", "-q", root, nested);
    git(nested, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "mine");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.existsSync(path.join(nested, "README.md"))).toBe(true);
    expect(repo.listInboxItems({ taskId: a.id })[0]).toMatchObject({ detail: expect.stringContaining("ignored/nested"), payload: { retry: true } });
  });

  it.each(["pre-commit", "pre-merge-commit"])("opens a retry item, not an agent item, when the %s hook fails", async (name) => {
    const { repo, root, task, mainHead, land } = await setup();
    const a = await task({ "a.txt": "a\n" });
    fs.writeFileSync(path.join(root, "main.txt"), "m\n");
    git(root, "add", "."); git(root, "commit", "-m", "main");
    const before = mainHead();
    fs.writeFileSync(path.join(root, ".git", "hooks", name), "#!/bin/sh\necho HOOK-9; exit 1\n", { mode: 0o755 });
    await land(a);
    expect(mainHead()).toBe(before);
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item.payload).toEqual({ retry: true });
    for (const part of ["HOOK-9", a.worktreePath!]) expect(item.detail).toContain(part);
  });

  it("takes a waiting task out of the queue when it is stopped", async () => {
    const { repo, queue, workspace, orchestrator, worktreeManager, dir, dataDir, task, mainFiles } = await setup({
      verify: (d) => `require("fs").writeFileSync(${JSON.stringify(path.join(d, "started"))}, ""); setTimeout(() => {}, 1500);`
    });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, mergeQueue: queue });
    const stop = (id: string) => app.request(`http://127.0.0.1:4000/api/tasks/${id}/stop`, {
      method: "POST", headers: { host: "127.0.0.1:4000", authorization: "Bearer t" }
    });
    const a = await task({ "a.txt": "a\n" });
    const b = await task({ "b.txt": "b\n" });
    queue.enqueue(a.id); queue.enqueue(b.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    expect((await stop(b.id)).status).toBe(200);
    expect(repo.getTask(b.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect((await stop(b.id)).status).toBe(404);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(repo.getTask(b.id)!.status).toBe("ready_to_merge");
    expect(mainFiles()).not.toContain("b.txt");
  });

  it("keeps the user's uncommitted edit, and an approval retries without an agent", async () => {
    const { repo, root, orchestrator, prompts, task, mainHead, land } = await setup();
    const a = await task({ "README.md": "a\n" });
    const before = mainHead();
    fs.writeFileSync(path.join(root, "README.md"), "mine\n");
    await land(a);
    expect(mainHead()).toBe(before);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("mine\n");
    expect(repo.getTask(a.id)!.status).toBe("needs_approval");
    const item = repo.listInboxItems({ taskId: a.id })[0]!;
    expect(item.payload).toEqual({ retry: true });
    for (const part of ["README.md", "approve", root]) expect(item.detail).toContain(part);

    git(root, "checkout", "README.md");
    const { task: approved } = await orchestrator.resolveInboxItem(item.id, "approved");
    expect(approved.status).toBe("ready_to_merge");
    expect(prompts).toEqual([]);
    expect(repo.listTaskRuns(a.id)).toEqual([]);
    await land(a);
    expect(repo.getTask(a.id)!.status).toBe("done");
  });

  it("hands an approved conflict to the agent, then lands on a second enqueue", async () => {
    const { repo, workspace, orchestrator, prompts, seenFile, land, waitForStatus, b, item } = await setupConflict();
    await orchestrator.resolveInboxItem(item.id, "approved");
    await waitForStatus(b, "ready_to_merge");
    expect(fs.readFileSync(seenFile, "utf8")).toContain("<<<<<<<");
    expect(prompts[0]).toContain("Clean Handoff");
    expect(prompts[0]).toContain("README.md");
    expect(prompts[0]).toContain("without conflict markers");
    await land(b);
    expect(repo.getTask(b.id)!.status).toBe("done");
    expect(fs.readFileSync(path.join(workspace.rootPath, "README.md"), "utf8")).toBe("a and b\n");
  });

  it("fails a rejected conflict and keeps its worktree", async () => {
    const { repo, orchestrator, b, item } = await setupConflict();
    await orchestrator.resolveInboxItem(item.id, "rejected");
    expect(repo.getTask(b.id)!.status).toBe("failed");
    expect(fs.existsSync(b.worktreePath!)).toBe(true);
  });

  it("does not land a task that was stopped while it was being tested", async () => {
    const { repo, queue, workspace, orchestrator, dir, task, mainHead } = await setup({
      verify: (d) => `require("fs").writeFileSync("junk.txt", ""); require("fs").writeFileSync(${JSON.stringify(path.join(d, "started"))}, ""); setTimeout(() => {}, 1500);`
    });
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    queue.enqueue(a.id);
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, "started"))).toBe(true), { timeout: 40_000, interval: 20 });
    expect(await orchestrator.stopTask(a.id)).toBe(true);
    await queue.whenIdle(workspace.id);
    expect(mainHead()).toBe(before);
    expect(repo.getTask(a.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")?.payload.summary).toMatch(/delete or restore[^]*\njunk\.txt/);
  });

  it("names uncommitted files after a daemon crash during the tests", async () => {
    const { repo, worktreeManager, task } = await setup();
    const a = await task({ "a.txt": "a\n" });
    await worktreeManager.commitAll(a.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(a.worktreePath!, "junk.txt"), "");
    repo.updateTaskStatus(a.id, "verifying");
    repo.setMergeQueuedAt(a.id, new Date().toISOString());
    await reconcileOnStartup(repo, worktreeManager);
    expect(repo.listEventsByTask(a.id).find((e) => e.type === "task.warning")?.payload.summary).toMatch(/\njunk\.txt$/);
  });

  it("drops a queued task that started running again", async () => {
    const { repo, queue, workspace, orchestrator, task, mainHead, waitForStatus } = await setup();
    const before = mainHead();
    const a = await task({ "a.txt": "a\n" });
    const comment = repo.createDiffComment({ taskId: a.id, filePath: "a.txt", startLine: 1, endLine: 1, body: "fix" });
    queue.enqueue(a.id);
    await orchestrator.runDiffCommentFix(a.id, comment.id);
    expect(repo.getTask(a.id)!.mergeQueuedAt).toBeNull();
    await queue.whenIdle(workspace.id);
    await waitForStatus(a, "ready_to_merge");
    expect(mainHead()).toBe(before);
  });

  it("returns an interrupted merge to ready_to_merge on startup", async () => {
    const { repo, worktreeManager, root, task } = await setup();
    const testing = await task({ "README.md": "task\n" });
    await worktreeManager.commitAll(testing.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    await worktreeManager.startConflictMerge(testing.worktreePath!, "main");
    repo.updateTaskStatus(testing.id, "verifying");
    const waiting = await task({ "a.txt": "a\n" });
    for (const t of [testing, waiting]) repo.setMergeQueuedAt(t.id, new Date().toISOString());

    await reconcileOnStartup(repo, worktreeManager);
    for (const t of [testing, waiting]) {
      expect(repo.getTask(t.id)).toMatchObject({ status: "ready_to_merge", mergeQueuedAt: null });
    }
    expect(git(testing.worktreePath!, "status", "--porcelain")).toBe("");
  });

  it("keeps an agent's resolved but uncommitted merge on startup, and lands it", async () => {
    const { repo, worktreeManager, root, task, land } = await setup();
    const a = await task({ "README.md": "task\n" });
    await worktreeManager.commitAll(a.worktreePath!, "task", () => false);
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(root, "commit", "-am", "main");
    await worktreeManager.startConflictMerge(a.worktreePath!, "main");
    fs.writeFileSync(path.join(a.worktreePath!, "README.md"), "resolved\n");
    repo.updateTaskStatus(a.id, "verifying");
    repo.setMergeQueuedAt(a.id, new Date().toISOString());
    await reconcileOnStartup(repo, worktreeManager);
    await land(repo.getTask(a.id)!);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("resolved\n");
  });

  it("enqueues over HTTP and answers 409 or 404 otherwise", async () => {
    const { repo, queue, workspace, orchestrator, worktreeManager, dataDir, task } = await setup();
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token: "t", dataDir, mergeQueue: queue });
    const post = (id: string) => app.request(`http://127.0.0.1:4000/api/tasks/${id}/enqueue-merge`, {
      method: "POST", headers: { host: "127.0.0.1:4000", authorization: "Bearer t" }
    });
    const a = await task({ "a.txt": "a\n" });
    const res = await post(a.id);
    expect(res.status).toBe(202);
    expect(((await res.json()) as { task: Task }).task).toMatchObject({ id: a.id, mergeQueuedAt: expect.any(String) });
    expect((await post(a.id)).status).toBe(409);
    expect((await post("task_none")).status).toBe(404);
    await queue.whenIdle(workspace.id);
    expect(repo.getTask(a.id)!.status).toBe("done");
    expect((await post(a.id)).status).toBe(409);
  });
});
