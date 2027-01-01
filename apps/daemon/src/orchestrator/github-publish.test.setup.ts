// Shared by the github-publish test files, which are split so that they run in parallel.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import { loadAcpConfig, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createDaemonApp } from "../server/app.js";
import { GithubFlow } from "./github-flow.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { copyTemplateGithubRepos } from "./test-git-template.js";
import { VerificationGate } from "./verification-gate.js";

const fixtures = fileURLToPath(new URL("../../../../packages/core/src/test-fixtures/", import.meta.url));
export const token = "c".repeat(64);
export const PR_URL = "https://github.com/acme/app/pull/5";

export let dir: string;
export let root: string;
export let bare: string;
export let scenario: string;
export let db: ReturnType<typeof openDatabase>;
export let repo: DaemonRepository;
export let orchestrator: RunOrchestrator;
export let worktreeManager: WorktreeManager;
export let app: ReturnType<typeof createDaemonApp>["app"];

export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
export const answer = (value: object) => fs.writeFileSync(scenario, JSON.stringify(value));
export const scenarioNow = () => JSON.parse(fs.readFileSync(scenario, "utf8")) as { prs?: unknown[] };
export const ghCalls = () => (fs.existsSync(`${scenario}.log`) ? fs.readFileSync(`${scenario}.log`, "utf8").trim().split("\n") : [])
  .map((line) => JSON.parse(line) as { args: string[]; stdin?: string });
export const creates = () => ghCalls().filter((call) => call.args[0] === "pr" && call.args[1] === "create");
/** The commit the remote has for a branch, or "" when it does not have it. */
export const remoteHead = (branch: string) => git(bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);

export function initGithubPublishEnv(): void {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ghpub-"));
  scenario = path.join(dir, "scenario.json");
  answer({});
  let bin = path.join(fixtures, "fake-gh.mjs");
  if (process.platform === "win32") {
    fs.copyFileSync(bin, path.join(dir, "fake-gh.mjs"));
    bin = path.join(dir, "gh.cmd");
    fs.writeFileSync(bin, `@node "%~dp0\\fake-gh.mjs" %*\r\n`);
  }
  bare = path.join(dir, "origin.git");
  vi.stubEnv("ACP_GH_BIN", bin);
  vi.stubEnv("FAKE_GH_FILE", scenario);
  // origin looks like GitHub, but its "ssh" is a script that serves the bare repository next to it.
  const slashes = (file: string) => file.replace(/\\/g, "/");
  vi.stubEnv("GIT_SSH_COMMAND", `"${slashes(process.execPath)}" "${slashes(path.join(fixtures, "fake-ssh.mjs"))}"`);
  vi.stubEnv("GIT_SSH_VARIANT", "simple");
  vi.stubEnv("FAKE_SSH_REPO", bare);
  // A rewrite of GitHub addresses in this machine's settings would send the test to the real one.
  vi.stubEnv("GIT_CONFIG_COUNT", "0");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "gitconfig"));
}

export async function cleanupGithubPublishEnv(): Promise<void> {
  await orchestrator.stopAll();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** A project on `mainBranch`, on GitHub, with one finished task that changed `files`. */
export async function setup({ mainBranch = "main", files = { "feature.txt": "new\n" } as Record<string, string>, denyPaths = [] as string[], bootstrap = {}, submodule = false } = {}) {
  root = path.join(dir, "repo");
  // Each flag is a file of the commit under test: "broken" fails, "moves" commits on the task's branch, "edits" saves a
  // file in the task's folder, "generates" writes a file, "needs" fails without it, "setup" wants what the bootstrap provides.
  const script = "const fs = require('fs'), path = require('path'), has = fs.existsSync; " +
    "const task = () => path.join('..', '..', 'worktrees', fs.readdirSync('../../worktrees')[0], " +
    "path.basename(process.cwd()).split('-check-')[0]); " +
    "if (has('setup')) { fs.writeFileSync('../../seen', process.cwd()); if (!has('shared/keep.txt') || !has('prepared')) process.exit(1); } " +
    "if (has('generates')) fs.writeFileSync('snapshot.txt', 'snap\\n'); " +
    "if (has('edits')) fs.writeFileSync(path.join(task(), 'late.txt'), 'late\\n'); " +
    "if (has('moves')) require('child_process').execFileSync('git', ['-C', task(), 'commit', '--allow-empty', '-qm', 'moved']); " +
    "process.exit(has('broken') || (has('needs') && !has('snapshot.txt') && !has('vendor/parser/snapshot.txt')) ? 1 : 0)";
  const test = [{ command: process.execPath, args: ["-e", script] }];
  const acpYaml = JSON.stringify({ version: 1, env: { denyPaths }, bootstrap, verify: { test } });
  const library = path.join(dir, "parser");
  if (submodule) {
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", mainBranch);
    // Write local config directly instead of spawning four git config processes.
    fs.appendFileSync(path.join(root, ".git", "config"),
      `[user]\n\temail = t@example.com\n\tname = T\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n`);
    fs.writeFileSync(path.join(root, ".acp.yaml"), acpYaml);
    git(dir, "init", "-q", library);
    fs.writeFileSync(path.join(library, "snapshot.txt"), "lib\n");
    git(library, "add", ".");
    git(library, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "lib");
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/parser");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    git(dir, "init", "-q", "--bare", bare);
    git(root, "remote", "add", "origin", "git@github.com:acme/app.git");
    git(root, "push", "-q", "origin", mainBranch);
  } else {
    copyTemplateGithubRepos(root, bare, { mainBranch, acpYaml });
  }

  db = openDatabase(path.join(dir, "data", "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  worktreeManager = new WorktreeManager();
  // No provider pool here: without this every manual check reports a missing reviewer and takes the task back.
  const gate = new VerificationGate();
  orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir: path.join(dir, "data"),
    verificationGate: { run: async (opts) => ({ ...await gate.run(opts), audit: null }) } as VerificationGate });
  const workspace = repo.createWorkspace({ name: "app", rootPath: root, mainBranch, acpConfig: loadAcpConfig(root), allowBootstrapCommands: true });
  const githubFlow = new GithubFlow({ repo, orchestrator, worktreeManager, dataDir: path.join(dir, "data") });
  app = createDaemonApp({ repo, orchestrator, worktreeManager, token, dataDir: path.join(dir, "data"), githubFlow }).app;

  const { id } = repo.createTask({ workspaceId: workspace.id, prompt: "#12 Crash on start\n\nFix it.", issueNumber: 12 });
  const { worktreePath, branchName } = await worktreeManager.createWorktree({
    repoPath: root, baseBranch: mainBranch, taskId: id, worktreeRoot: path.join(dir, "data", "worktrees", workspace.id)
  });
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(worktreePath, rel), text);
  if (submodule) {
    git(worktreePath, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
    // Only the task's own copy is left to take it from.
    fs.rmSync(library, { recursive: true, force: true });
  }
  repo.setTaskWorktree(id, worktreePath, branchName);
  repo.updateTaskStatus(id, "ready_to_merge");
  repo.createArtifact({ taskId: id, runId: null, kind: "evidence_bundle", title: "Evidence bundle", payload: {
    checks: [], riskyFiles: [], diffLineCount: 1,
    audit: { reviewerMembershipId: null, reviewerAdapter: null, sameMembershipFallback: false, summary: "Looks fine.", findings: [] }
  } });

  const publish = async (taskId = id) => {
    const res = await app.request(`http://127.0.0.1:4000/api/tasks/${taskId}/pull-request`, {
      method: "POST", headers: { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` }
    });
    return { status: res.status, body: (await res.json()) as { url?: string; created?: boolean; error?: string; task?: { prNumber: number; status: string } } };
  };
  const commit = (rel: string, message: string) => {
    fs.writeFileSync(path.join(worktreePath, rel), "x\n");
    git(worktreePath, "add", "-f", "--", rel);
    git(worktreePath, "commit", "-qm", message);
  };
  return { id, workspace, worktreePath, branch: branchName, publish, commit };
}
