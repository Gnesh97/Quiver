// Shared by the run-skills test files, which are split so that they run in parallel.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader, WorktreeManager } from "@acp/core";
import { TASK_PROFILES, type AdapterContract, type AdapterRunInput, type SkillScope } from "@acp/shared";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { SkillService } from "../skills/skill-service.js";
import { Checkpoints } from "./checkpoints.js";
import { ProviderPool } from "./provider-pool.js";
import { reconcileOnStartup } from "./reconcile.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { VerificationGate } from "./verification-gate.js";

export const cleanups: Array<() => Promise<void> | void> = [];

export async function cleanup(): Promise<void> {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
}

export interface Launch { input: AdapterRunInput; args: string[]; deny: string[]; allow: string[]; resumed?: boolean }
/** `scripts` are used up first, one per launch. */
export interface Agent { script: string; scripts: string[]; onLaunch?: (launch: Launch) => void }

/** The real adapter's command line is recorded; a harmless script runs in its place. */
function recorder(id: string, launches: Launch[], agent: Agent): AdapterContract {
  const real = getAdapter(id);
  const record = (input: AdapterRunInput, args: string[], resumed = false) => {
    const { deny = [], allow = [] } = input.settingsFile ? JSON.parse(fs.readFileSync(input.settingsFile, "utf8")).permissions ?? {} : {};
    const launch = { input, args, deny, allow, resumed };
    launches.push(launch);
    agent.onLaunch?.(launch);
    return { command: process.execPath, args: ["-e", agent.scripts.shift() ?? agent.script], cwd: input.cwd };
  };
  return Object.assign(Object.create(real) as AdapterContract, {
    buildCommand: (input: AdapterRunInput) => record(input, real.buildCommand(input).args),
    buildResumeCommand: (input: AdapterRunInput & { sessionId: string }) => record(input, real.buildResumeCommand(input).args, true)
  });
}

export function write(dir: string, body = "", extra: Record<string, string> = {}): string {
  const name = path.basename(dir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n${body || `Body of ${name}`}\n`);
  for (const [file, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

export interface Options { withSkills?: boolean; script?: string; scripts?: string[]; gate?: boolean; second?: string }

export function setup(adapterId = "claude-code", { withSkills = true, script = "", scripts = [], gate = false, second }: Options = {}) {
  // The machine's own CLI folders must not take part.
  for (const name of ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, undefined);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-run-skills-")));
  const [home, dataDir, builtin, root] = ["home", "data", "builtin", "repo"].map((name) => path.join(base, name)) as [string, string, string, string];
  for (const dir of [home, dataDir, builtin, root]) fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-b", "main");
  // Write local config directly instead of spawning git config processes.
  fs.appendFileSync(path.join(root, ".git", "config"), `[user]\n\temail = t@example.com\n\tname = T\n`);
  fs.writeFileSync(path.join(root, "README.md"), "init\n");
  git("add", ".");
  git("commit", "-m", "init");

  const config = path.join(base, "providers.yaml");
  const accounts = [adapterId, ...(second ? [second] : [])]
    .map((id, i) => `  - { id: m${i + 1}, adapter: ${id}, label: M${i + 1}, binary: x, priority: ${i + 1}, maxConcurrent: 1 }\n`).join("");
  fs.writeFileSync(config, `version: 1\nmemberships:\n${accounts}errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`);
  const launches: Launch[] = [];
  const agent: Agent = { script, scripts };
  const resolveAdapter = (id: string) => recorder(id, launches, agent);
  const skillsFile = path.join(base, "skills.yaml");
  fs.writeFileSync(skillsFile, "version: 1\nskills:\n  - { id: house, profiles: [quick_fix], keywords: [], instructions: House rules }\nmcpTools: {}\n");
  const openRuntime = () => {
    const db = openDatabase(path.join(dataDir, "acp.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const loader = new ProvidersConfigLoader(config);
    const providerPool = new ProviderPool(repo, loader);
    const skills = new SkillService({ repo, providerPool, dataDir, builtinDir: builtin, home });
    const store = new CheckpointStore(db);
    const newOrchestrator = () => new RunOrchestrator({
      repo, providerPool, dataDir, resolveAdapter, skillsFile,
      checkpoints: new Checkpoints({ store }),
      getMcpEndpoint: () => ({ baseUrl: "http://127.0.0.1:1", token: "t".repeat(64) }),
      worktreeManager: new WorktreeManager(),
      verificationGate: gate ? new VerificationGate({ providerPool, resolveAdapter }) : undefined,
      skills: withSkills ? skills : undefined
    });
    const orchestrator = newOrchestrator();
    const settled = (taskId: string) =>
      vi.waitFor(() => expect(["queued", "running", "verifying"]).not.toContain(repo.getTask(taskId)!.status), { timeout: 60_000 });
    const close = async () => {
      await orchestrator.stopAll();
      db.close();
      loader.close();
    };
    return { repo, providerPool, skills, store, newOrchestrator, orchestrator, settled, close };
  };
  let runtime = openRuntime();
  const ws = runtime.repo.createWorkspace({ name: "demo", rootPath: root, mainBranch: "main" });
  cleanups.push(async () => {
    await runtime.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  const restart = async () => {
    await runtime.close();
    runtime = openRuntime();
    await reconcileOnStartup(runtime.repo, new WorktreeManager(), dataDir);
    return runtime;
  };
  return { ...runtime, home, dataDir, builtin, ws, launches, resolveAdapter, agent, global: path.join(dataDir, "skills"), restart };
}

export const ref = (name: string, scope: SkillScope = "global") => ({ scope, name });
export const PREFIX = TASK_PROFILES.quick_fix.promptPrefix;
export const RATE_LIMITED = "require('fs').writeFileSync('partial.txt', 'half'); console.error('429 rate limit'); process.exitCode = 1;";
export const says = (event: object) => `console.log(${JSON.stringify(JSON.stringify(event))});`;
export const SESSION = says({ type: "system", subtype: "init", session_id: "sess-1" });
export const HANGS = `${SESSION} setInterval(() => {}, 1000);`;
export const CHOSEN = "# Selected skills";
export const DIFF = "## Current Worktree Diff";
export const edit = (dir: string) => write(dir, "EDITED BODY");
export const drop = (dir: string) => fs.rmSync(dir, { recursive: true });
export const warnings = (f: ReturnType<typeof setup>, taskId: string) =>
  f.repo.listEventsByTask(taskId).filter((e) => e.type === "task.warning").map((e) => String(e.payload.summary));
export const added = (f: ReturnType<typeof setup>, taskId: string) =>
  f.repo.listEventsByTask(taskId).filter((e) => e.type === "skill.selected").map((e) => e.payload.name);
export const hasSession = (f: ReturnType<typeof setup>, taskId: string) =>
  vi.waitFor(() => expect(f.repo.listTaskRuns(taskId)[0]?.externalSessionId).toBe("sess-1"), { timeout: 20_000 });
