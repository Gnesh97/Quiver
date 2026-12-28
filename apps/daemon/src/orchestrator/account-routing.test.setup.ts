// Shared by the account-routing test files, which are split so that they run in parallel.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorktreeManager, ProvidersConfigLoader, RoutingConfigLoader } from "@acp/core";
import type { AdapterContract, ModelSelection, QuotaWindow } from "@acp/shared";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { Checkpoints } from "./checkpoints.js";
import { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { copyTemplateRepo, createStubWorktreeManager } from "./test-git-template.js";

export const cleanups: Array<() => unknown> = [];
export async function runCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

export function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-acct-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

export function linkedCodexHome() {
  const home = path.join(tmp(), "codex-home");
  fs.symlinkSync(tmp(), home, "junction");
  return {
    home,
    retarget: () => {
      fs.rmSync(home);
      fs.symlinkSync(tmp(), home, "junction");
    }
  };
}

export const THREAD = "0199a213-81c0-7800-8aa1-bbab2a035a53";
export const PINNED = {
  mode: "pinned",
  primary: { accountId: "m2", model: "claude-haiku-5-5", reasoningEffort: "low" },
  fallback: { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "xhigh" }
} as const satisfies ModelSelection;
export const NEXT_PIN = { ...PINNED, primary: { ...PINNED.primary, model: "claude-sonnet-5-6" } } as const;

/** Prints one JSON line; `utilization` in it is what the account reports. */
export function fakeAdapter(id: string, report: Record<string, unknown> = {}, sleepMs = 0): AdapterContract {
  const script = `console.log(JSON.stringify({...${JSON.stringify(report)}, home: process.env.CODEX_HOME ?? null}));setTimeout(() => {}, ${sleepMs})`;
  return {
    id,
    binary: process.execPath,
    capabilities: {
      supportsJsonStream: true, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false
    },
    buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script], cwd }),
    buildResumeCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", script], cwd }),
    healthCheck: async () => ({ ok: true, version: "test", error: null }),
    classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line) => {
      const data = JSON.parse(line) as Record<string, unknown>;
      return { type: "run.output", summary: line, data, highSignal: true,
        ...(typeof data.thread === "string" ? { externalSessionId: data.thread } : {}) };
    },
    readUsage: (data) => typeof data.utilization === "number" ? { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 } : null,
    readQuota: (data, now): QuotaWindow[] => typeof data.utilization === "number"
      ? [{ window: "five_hour", usedRatio: data.utilization, resetsAt: new Date(now.getTime() + 3_600_000).toISOString(),
          status: "ok", observedAt: now.toISOString() }]
      : []
  };
}

export function setup(adapters: AdapterContract[], { codexHome, limit = 2, realGit = false }: { codexHome?: string; limit?: number; realGit?: boolean } = {}) {
  const repoDir = tmp();
  if (realGit) {
    copyTemplateRepo(repoDir);
  } else {
    fs.writeFileSync(path.join(repoDir, "README.md"), "init\n");
  }
  const dataDir = tmp();
  const common = `concurrencyLimit: ${limit}, windowLimit: 100, windowDurationSec: 18000, enabled: true`;
  fs.writeFileSync(path.join(dataDir, "providers.yaml"),
    `version: 1\nmemberships:\n` +
    `  - { id: m1, adapter: codex-cli, label: Codex Primary, binary: ${JSON.stringify(process.execPath)}, priority: 1, ${common}${codexHome ? `, codexHome: ${JSON.stringify(codexHome)}` : ""} }\n` +
    `  - { id: m2, adapter: claude-code, label: Claude Primary, binary: ${JSON.stringify(process.execPath)}, priority: 2, ${common} }\n` +
    `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`);
  const db = openDatabase(path.join(dataDir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(path.join(dataDir, "providers.yaml"));
  const pool = new ProviderPool(repo, loader);
  const routingConfigLoader = new RoutingConfigLoader(path.resolve(__dirname, "../../../../config/routing.yaml"));
  const checkpointStore = new CheckpointStore(db);
  const worktreeManager = realGit ? new WorktreeManager() : createStubWorktreeManager();
  const checkpoints = realGit ? new Checkpoints({ store: checkpointStore }) : undefined;
  const newOrchestrator = () => new RunOrchestrator({
    repo, dataDir, providerPool: pool, routingConfigLoader, worktreeManager,
    checkpoints,
    resolveAdapter: (id) => adapters.find((a) => a.id === id)!
  });
  const orchestrator = newOrchestrator();
  const ws = repo.createWorkspace({ name: "demo", rootPath: repoDir, mainBranch: "main" });
  cleanups.push(async () => {
    await orchestrator.stopAll();
    loader.close();
    routingConfigLoader.close();
    db.close();
  });
  const finished = async (taskId: string) => {
    const deadline = Date.now() + 40_000;
    while ((repo.getTask(taskId)!.status === "running" || orchestrator.isBusy(taskId)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const routed = (taskId: string) => repo.listEventsByTask(taskId).find((e) => e.type === "routing.selected")!.payload;
  const usageRows = () => db.prepare("SELECT score, tier, effort, input_tokens FROM run_usage").all() as Array<Record<string, unknown>>;
  return { repo, pool, orchestrator, ws, finished, routed, usageRows, routingConfigLoader, newOrchestrator, checkpointStore };
}
