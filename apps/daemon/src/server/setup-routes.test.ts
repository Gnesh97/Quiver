import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAcpConfig, WorktreeManager } from "@acp/core";
import { SetupProposalSchema } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { RunOrchestrator, verificationCommandsApproved } from "../orchestrator/run-orchestrator.js";
import { createDaemonApp } from "./app.js";

const setup = {
  version: 1,
  bootstrap: { link: ["node_modules"] },
  verify: { test: [{ command: "npm", args: ["test"] }] }
};

describe("Workspace setup routes", () => {
  let dataDir: string;
  let repoDir: string;
  let configFile: string;
  let db: ReturnType<typeof openDatabase>;
  let repo: DaemonRepository;
  let workspaceId: string;
  let app: ReturnType<typeof createDaemonApp>["app"];
  const token = "c".repeat(64);
  const headers = {
    Host: "127.0.0.1:4000",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-setup-"));
    repoDir = path.join(dataDir, "repo");
    configFile = path.join(repoDir, ".acp.yaml");
    fs.mkdirSync(repoDir);
    execFileSync("git", ["init", "-b", "trunk"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    execFileSync("git", ["add", "package.json"], { cwd: repoDir });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "init"], { cwd: repoDir });

    db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    repo = new DaemonRepository(db);
    workspaceId = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "trunk" }).id;
    const worktreeManager = new WorktreeManager();
    const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir });
    ({ app } = createDaemonApp({ repo, worktreeManager, orchestrator, dataDir, token }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function request(body?: string, id = workspaceId) {
    return app.request(`http://127.0.0.1:4000/api/workspaces/${id}/setup`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body
    });
  }

  it("detects a Node project and proposes valid setup without writing a file", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    const proposal = SetupProposalSchema.parse(await response.json());
    expect(proposal.exists).toBe(false);
    expect(proposal.stacks).toContain("node");
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each([true, false])("writes and persists setup with approve=%s", async (approve) => {
    const response = await request(JSON.stringify({ setup, approve }));
    expect(response.status).toBe(201);
    expect(fs.existsSync(configFile)).toBe(true);
    const acpConfig = loadAcpConfig(repoDir);
    expect(acpConfig).toMatchObject(setup);
    const workspace = repo.getWorkspace(workspaceId)!;
    expect(await response.json()).toEqual({ workspace, acpConfig });
    expect(workspace.allowBootstrapCommands).toBe(approve);
    expect(verificationCommandsApproved(workspace, acpConfig)).toBe(approve);

    const detected = await request();
    expect(detected.status).toBe(200);
    expect(await detected.json()).toMatchObject({ exists: true });
  });

  it("returns 409 and preserves existing YAML bytes and workspace state", async () => {
    const original = Buffer.from("# keep this comment\r\nversion: 1\r\n");
    fs.writeFileSync(configFile, original);
    const before = repo.getWorkspace(workspaceId);
    const response = await request(JSON.stringify({ setup, approve: true }));
    expect(response.status).toBe(409);
    expect(fs.readFileSync(configFile)).toEqual(original);
    expect(repo.getWorkspace(workspaceId)).toEqual(before);
  });

  it("returns 409 and preserves workspace approval when YAML changes before reload", async () => {
    const before = repo.getWorkspace(workspaceId)!;
    const readFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === configFile) {
        return "version: 1\nbootstrap:\n  link: [node_modules]\nverify:\n  test:\n    - command: pnpm\n      args: [test]\n";
      }
      return readFileSync(file, options as never);
    });

    const response = await request(JSON.stringify({ setup, approve: true }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: ".acp.yaml changed during setup; approval was not saved" });
    const workspace = repo.getWorkspace(workspaceId)!;
    expect(workspace.allowBootstrapCommands).toBe(false);
    expect(workspace.acpConfig).toEqual(before.acpConfig);
  });

  it.each([
    ["approve", { setup }],
    ["setup", { setup: { version: 1, bootstrap: { link: ["../outside"] } }, approve: true }]
  ] as const)("rejects invalid %s without writing YAML", async (field, input) => {
    const response = await request(JSON.stringify(input));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { fieldErrors: { [field]: expect.any(Array) } } });
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it("rejects malformed JSON without writing YAML", async () => {
    const response = await request("{");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON body" });
    expect(fs.existsSync(configFile)).toBe(false);
  });

  it.each(["GET", "POST"])("%s returns 404 for an unknown workspace", async (method) => {
    const body = method === "POST" ? JSON.stringify({ setup, approve: true }) : undefined;
    const response = await request(body, "missing");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Workspace not found" });
  });

  it.each(["GET", "POST"])("%s returns 400 for a missing workspace directory", async (method) => {
    fs.renameSync(repoDir, path.join(dataDir, "moved"));
    const body = method === "POST" ? JSON.stringify({ setup, approve: true }) : undefined;
    const response = await request(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Workspace directory does not exist" });
  });

  it.each(["GET", "POST"])("%s returns 400 when the workspace path is a file", async (method) => {
    fs.renameSync(repoDir, path.join(dataDir, "moved"));
    fs.writeFileSync(repoDir, "");
    const body = method === "POST" ? JSON.stringify({ setup, approve: true }) : undefined;
    const response = await request(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Workspace directory does not exist" });
  });
});
