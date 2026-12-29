import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { GithubFlow } from "../orchestrator/github-flow.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "./app.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-entity-routes-"));
  const root = path.join(dataDir, "repo");
  fs.mkdirSync(root);
  cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));

  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Route Test"], { cwd: root });
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  execFileSync("git", ["add", "a.txt"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root, stdio: "ignore" });

  const db = openDatabase(path.join(dataDir, "db.sqlite"));
  runMigrations(db);
  cleanups.push(() => db.close());

  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "demo", rootPath: root, mainBranch: "main" });
  const worktreeManager = new WorktreeManager();
  const orchestrator = new RunOrchestrator({ repo, dataDir, worktreeManager });
  const githubFlow = new GithubFlow({ repo, orchestrator, worktreeManager, dataDir });
  const token = "e".repeat(64);
  const headers = {
    Host: "127.0.0.1:4000",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
  const { app } = createDaemonApp({ repo, dataDir, token, worktreeManager, orchestrator, githubFlow });
  return { app, headers, repo, workspace, root, dataDir };
}

describe("github entity and diff summary routes", () => {
  it("validates workspace and ref cap for POST /api/workspaces/:id/github-entities", async () => {
    const f = fixture();
    const call = (wsId: string, body: unknown) =>
      f.app.request(`http://127.0.0.1:4000/api/workspaces/${wsId}/github-entities`, {
        method: "POST",
        headers: f.headers,
        body: JSON.stringify(body)
      });

    expect((await call("missing", { refs: [] })).status).toBe(404);
    expect((await call(f.workspace.id, { refs: [{ kind: "pr", number: -1 }] })).status).toBe(400);

    const tooMany = Array.from({ length: 16 }, (_, i) => ({ kind: "pr", number: i + 1 }));
    expect((await call(f.workspace.id, { refs: tooMany })).status).toBe(400);

    const ok = await call(f.workspace.id, { refs: [] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ repo: null, available: true, entities: {} });
  });

  it("returns 404, live summary, and deleted-worktree evidence fallback for GET /api/tasks/:id/diff-summary", async () => {
    const f = fixture();
    const get = (id: string) =>
      f.app.request(`http://127.0.0.1:4000/api/tasks/${id}/diff-summary`, { headers: f.headers });

    expect((await get("missing")).status).toBe(404);

    // Live worktree diff
    fs.writeFileSync(path.join(f.root, "a.txt"), "one\nthree\nfour\n");
    const liveTask = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "live diff" });
    f.repo.setTaskWorktree(liveTask.id, f.root, "main");
    f.repo.updateTaskStatus(liveTask.id, "ready_to_merge");

    const liveRes = await get(liveTask.id);
    expect(liveRes.status).toBe(200);
    const live = await liveRes.json();
    expect(live).toMatchObject({
      available: true,
      fileCount: 1,
      totalAdded: 2,
      totalRemoved: 1
    });

    // Deleted worktree with stored evidence_bundle fallback
    const goneTask = f.repo.createTask({ workspaceId: f.workspace.id, prompt: "gone diff" });
    f.repo.setTaskWorktree(goneTask.id, path.join(f.dataDir, "deleted-worktree"), "acp/gone");
    f.repo.updateTaskStatus(goneTask.id, "done");
    f.repo.createArtifact({
      workspaceId: f.workspace.id,
      taskId: goneTask.id,
      kind: "evidence_bundle",
      title: "Checks",
      payload: { checks: [], audit: null, riskyFiles: [], diffLineCount: 27 }
    });

    const goneRes = await get(goneTask.id);
    expect(goneRes.status).toBe(200);
    expect(await goneRes.json()).toEqual({
      available: false,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      fileCount: 0,
      diffLineCount: 27
    });
  });
});
