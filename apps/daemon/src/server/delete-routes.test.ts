import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { LeadChatOrchestrator } from "../chat/lead-chat-orchestrator.js";
import { processStartTime, ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "./app.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-delete-route-"));
  const root = path.join(dataDir, "repo");
  fs.mkdirSync(root);
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  execFileSync("git", ["init", "-b", "trunk"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "delete@test"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Delete Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd: root });
  execFileSync("git", ["commit", "-m", "seed"], { cwd: root, stdio: "ignore" });
  const db = openDatabase(path.join(dataDir, "db.sqlite"));
  runMigrations(db);
  cleanups.push(() => db.close());
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "delete", rootPath: root, mainBranch: "trunk" });
  const token = "d".repeat(64);
  const headers = { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const worktreeManager = new WorktreeManager();
  const orchestrator = new RunOrchestrator({
    repo, dataDir, worktreeManager,
    resolveAdapter: () => ({
      ...getAdapter("codex-cli"), binary: process.execPath,
      buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd })
    })
  });
  const file = path.join(dataDir, "providers.yaml");
  fs.writeFileSync(file, "version: 1\nmemberships:\n  - { id: test, adapter: codex-cli, label: Test, binary: fake, priority: 1 }\nerrorRules: {}\n");
  const providerPool = new ProviderPool(repo, new ProvidersConfigLoader(file));
  const leadChat = new LeadChatOrchestrator({ repo, dataDir, providerPool });
  const app = createDaemonApp({ repo, dataDir, token, worktreeManager, orchestrator, leadChat });
  return { repo, workspace, app, headers, orchestrator, leadChat, worktreeManager };
}

describe("chat and task deletion routes", () => {
  it("trims valid chat titles, rejects empty titles, and returns 404 for an unknown chat", async () => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const request = (id: string, body: unknown) => f.app.app.request(`http://127.0.0.1:4000/api/chats/${id}`, {
      method: "PATCH", headers: f.headers, body: JSON.stringify(body)
    });
    expect((await request(chat.id, { title: "  hello  " })).status).toBe(200);
    expect(f.repo.getChatSession(chat.id)?.title).toBe("hello");
    expect((await request(chat.id, { title: "   " })).status).toBe(400);
    expect((await request("missing", { title: "hello" })).status).toBe(404);
  });

  it("deletes an inactive task, rejects a running task without consent, and accepts explicit stop consent", async () => {
    const f = fixture();
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "delete" });
    const send = (id: string, body?: unknown) => f.app.app.request(`http://127.0.0.1:4000/api/tasks/${id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify(body ?? {})
    });
    expect((await send("missing")).status).toBe(404);
    expect((await send(task.id)).status).toBe(200);
    expect(f.repo.getTask(task.id)).toBeNull();
    const { task: running, run } = await f.orchestrator.startTask(f.workspace, "running", "codex-cli");
    try {
      const before = f.repo.getTask(running.id)!;
      expect((await send(running.id, { discardChanges: true })).status).toBe(409);
      expect((await send(running.id, { stopRunning: true, discardChanges: true })).status).toBe(200);
      expect(f.repo.getTask(running.id)).toBeNull();
      expect(run.pid).toBeTruthy();
      expect(() => process.kill(run.pid!, 0)).toThrow();
      expect(fs.existsSync(before.worktreePath!)).toBe(false);
      expect(() => execFileSync("git", ["show-ref", "--verify", "refs/heads/" + before.branchName],
        { cwd: f.workspace.rootPath, stdio: "ignore" })).toThrow();
    } finally {
      await f.orchestrator.stopAll();
    }
  });

  it("deletes a chat's tasks before deleting the chat", async () => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "child", chatSessionId: chat.id });
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, { method: "DELETE", headers: f.headers });
    expect(response.status).toBe(200);
    expect(f.repo.getChatSession(chat.id)).toBeNull();
    expect(f.repo.getTask(task.id)).toBeNull();
    expect((await f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, { method: "DELETE", headers: f.headers })).status).toBe(404);
  });

  it("refuses a merge and refuses an untracked active run even with consent", async () => {
    const f = fixture();
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "merge" });
    const send = () => f.app.app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ stopRunning: true, discardChanges: true })
    });
    f.repo.updateTaskStatus(task.id, "verifying");
    f.repo.setMergeQueuedAt(task.id, new Date().toISOString());
    expect((await send()).status).toBe(409);
    f.repo.setMergeQueuedAt(task.id, null);
    f.repo.updateTaskStatus(task.id, "needs_approval");
    f.repo.createTaskRun({ taskId: task.id, provider: "test", pid: null, logPath: "run.jsonl" });
    expect((await send()).status).toBe(409);
    expect(f.repo.getTask(task.id)).not.toBeNull();
  });

  it("keeps a chat and all its rows if any child needs further consent", async () => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const child = { workspaceId: f.workspace.id, prompt: "child", chatSessionId: chat.id };
    f.repo.createTask(child);
    f.repo.updateTaskStatus(f.repo.createTask(child).id, "running");
    const res = await f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ discardChanges: true })
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONFLICT" });
    expect(f.repo.listTasksByChatSession(chat.id)).toHaveLength(2);
  });

  it("keeps the row when real worktree cleanup fails", async () => {
    const f = fixture();
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "broken worktree" });
    const worktree = path.join(f.workspace.rootPath, "missing-worktree");
    fs.mkdirSync(worktree);
    f.repo.setTaskWorktree(task.id, worktree, "delete-test-branch");
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ discardChanges: true })
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(f.repo.getTask(task.id)).not.toBeNull();
  });

  it("cancels a paused report of a deleted task, so the chat accepts a message again", async () => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "reported", chatSessionId: chat.id });
    f.repo.models.setPendingTurn(chat.id, {
      pauseId: "pause_1", messageId: null, reportTaskId: task.id, dispatchedTaskIds: [], skills: []
    });
    f.repo.updateChatSession(chat.id, { status: "awaiting_model" });
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, { method: "DELETE", headers: f.headers });
    expect(response.status).toBe(200);
    expect(f.repo.getChatSession(chat.id)?.status).toBe("idle");
    expect(f.repo.models.pendingTurn(chat.id)).toBeNull();
    // A paused chat refuses a message before storing it.
    const sent = f.leadChat.sendMessage(chat.id, "hello").catch(() => null);
    expect(f.repo.listChatMessages(chat.id).map((message) => message.content)).toContain("hello");
    await f.leadChat.stopAll();
    await sent;
  });

  it("refuses to delete a chat whose recorded lead process is still alive", async () => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "child", chatSessionId: chat.id });
    f.repo.models.setPendingTurn(chat.id, {
      pauseId: "pause_1", messageId: "message_1", reportTaskId: null, dispatchedTaskIds: [], skills: [], attemptPid: process.pid
    });
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, { method: "DELETE", headers: f.headers });
    expect(response.status).toBe(409);
    expect(f.repo.getTask(task.id)).not.toBeNull();
    expect(f.repo.getChatSession(chat.id)).not.toBeNull();
  });

  it.each([
    ["handles a recorded PID with another start time", () => Promise.resolve(1), process.platform === "linux" ? 409 : 200],
    ["refuses when the start time matches the recorded lead process", () => processStartTime(process.pid), 409]
  ])("%s", async (_name, startedAt, status) => {
    const f = fixture();
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    f.repo.models.setPendingTurn(chat.id, {
      pauseId: "pause_1", messageId: "message_1", reportTaskId: null, dispatchedTaskIds: [], skills: [],
      attemptPid: process.pid, attemptStartedAt: (await startedAt())!
    });
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, { method: "DELETE", headers: f.headers });
    expect(response.status).toBe(status);
  }, 30_000);

  it("holds queued merges before the worktree check and releases them when the deletion fails", async () => {
    const f = fixture();
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "held" });
    f.repo.setTaskWorktree(task.id, path.join(f.workspace.rootPath, "held"), "held-branch");
    let held: unknown;
    vi.spyOn(f.orchestrator, "assertTaskFilesRemovable").mockImplementation(async () => {
      held = f.orchestrator.mergeHold(task.id);
      throw new Error("check failed");
    });
    await f.app.app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ discardChanges: true })
    });
    expect(held).toBeDefined();
    expect(f.orchestrator.mergeHold(task.id)).toBeUndefined();
  });

  function twoWorktrees(f: ReturnType<typeof fixture>) {
    const chat = f.repo.createChatSession({ workspaceId: f.workspace.id });
    const children = ["one", "two"].map((name) => {
      const worktree = path.join(f.workspace.rootPath, `wt-${name}`);
      execFileSync("git", ["worktree", "add", "-b", `branch-${name}`, worktree, "trunk"],
        { cwd: f.workspace.rootPath, stdio: "ignore" });
      const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: name, chatSessionId: chat.id });
      f.repo.setTaskWorktree(task.id, worktree, `branch-${name}`);
      return { id: task.id, worktree };
    });
    const send = () => f.app.app.request(`http://127.0.0.1:4000/api/chats/${chat.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ discardChanges: true })
    });
    return { chat, children, send };
  }

  it("removes no worktree when a later one is locked", async () => {
    const f = fixture();
    const { chat, children, send } = twoWorktrees(f);
    execFileSync("git", ["worktree", "lock", children[1]!.worktree], { cwd: f.workspace.rootPath });
    expect((await send()).status).toBe(409);
    for (const child of children) expect(fs.existsSync(child.worktree)).toBe(true);
    expect(f.repo.listTasksByChatSession(chat.id)).toHaveLength(2);
  });

  it("names the already deleted files when the second cleanup fails", async () => {
    const f = fixture();
    const { chat, children, send } = twoWorktrees(f);
    const remove = f.worktreeManager.removeWorktree.bind(f.worktreeManager);
    vi.spyOn(f.worktreeManager, "removeWorktree").mockImplementation((repoPath, worktreePath, ...rest) =>
      worktreePath === children[1]!.worktree ? Promise.reject(new Error("in use")) : remove(repoPath, worktreePath, ...rest));
    const response = await send();
    expect(response.status).toBe(409);
    const { error } = await response.json() as { error: string };
    expect(error).toContain(`(${children[0]!.id})`);
    expect(error).not.toContain(`(${children[1]!.id})`);
    expect(fs.existsSync(children[0]!.worktree)).toBe(false);
    expect(fs.existsSync(children[1]!.worktree)).toBe(true);
    expect(f.repo.listTasksByChatSession(chat.id)).toHaveLength(2);
  });

  it("uses a real git worktree and branch for cleanup", async () => {
    const f = fixture();
    const worktree = path.join(f.workspace.rootPath, "real-worktree");
    execFileSync("git", ["worktree", "add", "-b", "delete-test-branch", worktree, "trunk"], { cwd: f.workspace.rootPath });
    const task = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "real worktree" });
    f.repo.setTaskWorktree(task.id, worktree, "delete-test-branch");
    const response = await f.app.app.request(`http://127.0.0.1:4000/api/tasks/${task.id}`, {
      method: "DELETE", headers: f.headers, body: JSON.stringify({ discardChanges: true })
    });
    expect(response.status).toBe(200);
    expect(f.repo.getTask(task.id)).toBeNull();
    expect(fs.existsSync(worktree)).toBe(false);
    expect(() => execFileSync("git", ["show-ref", "--verify", "refs/heads/delete-test-branch"], { cwd: f.workspace.rootPath })).toThrow();
  });
});
