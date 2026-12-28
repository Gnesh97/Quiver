import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialSelectionState, type AdapterContract, type ModelSelection, type QuotaWindow } from "@acp/shared";
import { ProvidersConfigLoader, RoutingConfigLoader, WorktreeManager } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { CheckpointStore } from "../db/checkpoint-store.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { codexEnv, codexHomeOf, ProviderPool } from "./provider-pool.js";
import { readRunLogs } from "../storage/jsonl-logger.js";
import { RunOrchestrator } from "./run-orchestrator.js";
import { Checkpoints } from "./checkpoints.js";
import { reconcileOnStartup } from "./reconcile.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-acct-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }));
  return dir;
}

function linkedCodexHome() {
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

const THREAD = "0199a213-81c0-7800-8aa1-bbab2a035a53";
const PINNED = {
  mode: "pinned",
  primary: { accountId: "m2", model: "claude-haiku-5-5", reasoningEffort: "low" },
  fallback: { accountId: "m1", model: "gpt-6-luna", reasoningEffort: "xhigh" }
} as const satisfies ModelSelection;
const NEXT_PIN = { ...PINNED, primary: { ...PINNED.primary, model: "claude-sonnet-5-6" } } as const;

/** Prints one JSON line; `utilization` in it is what the account reports. */
function fakeAdapter(id: string, report: Record<string, unknown> = {}, sleepMs = 0): AdapterContract {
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

function setup(adapters: AdapterContract[], { codexHome, limit = 2 }: { codexHome?: string; limit?: number } = {}) {
  const repoDir = tmp();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir });
  git("init", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n");
  git("add", "README.md");
  git("commit", "-m", "init");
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
  const newOrchestrator = () => new RunOrchestrator({
    repo, dataDir, providerPool: pool, routingConfigLoader, worktreeManager: new WorktreeManager(),
    checkpoints: new Checkpoints({ store: checkpointStore }),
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

describe("account routing", () => {
  it("keeps a queued task waiting while its saved model is not offered, until another is chosen", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const retired = { mode: "pinned", primary: { accountId: "m1", model: "gpt-5.5", reasoningEffort: "low" }, fallback: null } as const;
    const task = t.repo.createTask({ workspaceId: t.ws.id, prompt: "p", selection: retired });
    await expect(t.orchestrator.startTask(t.ws, "p", { taskId: task.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.repo.getTask(task.id)!.status).toBe("queued");
    expect(t.repo.listEventsByTask(task.id).map((e) => e.type)).toContain("task.warning");

    t.orchestrator.updateSelection(task.id, { selection: PINNED, revision: 0 });
    await t.orchestrator.startTask(t.ws, "p", { taskId: task.id });
    await t.finished(task.id);
    expect(t.repo.listTaskRuns(task.id).map((r) => r.membershipId)).toEqual(["m2"]);
  });

  it("updates an idle task's model with revision and catalog checks", () => {
    const { orchestrator, repo, ws } = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const task = repo.createTask({ workspaceId: ws.id, prompt: "p" });
    const update = { selection: PINNED, revision: 0 };

    expect(orchestrator.updateSelection(task.id, update).selectionState).toEqual({
      selection: PINNED, activeSlot: null, nextSelection: null, revision: 1
    });
    expect(() => orchestrator.updateSelection(task.id, { ...update, selection: NEXT_PIN })).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    const invalid = { ...PINNED, primary: { ...PINNED.primary, model: "invalid-model" } };
    expect(() => orchestrator.updateSelection(task.id, { selection: invalid, revision: 1 })).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(repo.models.readTask(task.id).selection).toEqual(PINNED);
  });

  it("requires quota continuation to apply a model change to a paused task", () => {
    const { orchestrator, repo, ws } = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const task = repo.createTask({ workspaceId: ws.id, prompt: "p", selection: PINNED });
    const item = orchestrator.openInbox(task.id, null, "quota_reached", "Account limit", "Choose an available account", {});

    expect(() => orchestrator.updateSelection(task.id, { selection: NEXT_PIN, revision: 0 })).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(repo.getInboxItem(item.id)?.status).toBe("pending");
    expect(repo.models.readTask(task.id)).toMatchObject({ selection: PINNED, nextSelection: null, revision: 0 });
  });

  it("keeps the active process and applies a pending model once on the next successful launch", async () => {
    const release = path.join(tmp(), "release");
    const claude = fakeAdapter("claude-code");
    const command = vi.spyOn(claude, "buildCommand").mockImplementationOnce(({ cwd }) => ({
      command: process.execPath, cwd, args: ["-e", `const fs = require("node:fs");
        const timer = setInterval(() => fs.existsSync(process.argv[1]) && clearInterval(timer), 25);`, release]
    }));
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    const revision = task.selectionState!.revision;

    expect(t.orchestrator.updateSelection(task.id, { selection: NEXT_PIN, revision }).selectionState).toEqual({
      selection: PINNED, activeSlot: "primary", nextSelection: NEXT_PIN, revision: revision + 1
    });
    expect(t.repo.listTaskRuns(task.id)).toMatchObject([{ id: run.id, pid: run.pid, status: "running" }]);
    fs.writeFileSync(release, "");
    await t.finished(task.id);
    expect(t.repo.getTask(task.id)?.status).toBe("done");
    expect(t.repo.models.readTask(task.id)).toMatchObject({ selection: PINNED, nextSelection: NEXT_PIN, revision: revision + 1 });

    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix it" });
    command.mockImplementationOnce(() => { throw new Error("failed to build command"); });
    await expect(t.orchestrator.runDiffCommentFix(task.id, comment.id)).rejects.toThrow("failed to build command");
    expect(t.repo.models.readTask(task.id)).toMatchObject({ selection: PINNED, nextSelection: NEXT_PIN, revision: revision + 1 });

    const fix = await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    expect(fix.run).toMatchObject({ model: NEXT_PIN.primary.model, selection: NEXT_PIN });
    expect(t.repo.models.readTask(task.id)).toMatchObject({ selection: NEXT_PIN, nextSelection: null, revision: revision + 2 });
    await t.finished(task.id);
    await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    expect(t.repo.models.readTask(task.id).revision).toBe(revision + 2);
  });

  it("stages a choice edited during preparation while recording the model that launched", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", {
      selection: PINNED,
      onCreated: ({ id }) => { t.orchestrator.updateSelection(id, { selection: NEXT_PIN, revision: 0 }); }
    });

    expect(run.selection).toEqual(PINNED);
    expect(task.selectionState).toMatchObject({ selection: PINNED, activeSlot: "primary", nextSelection: NEXT_PIN });
  });

  it("previews and launches the exact Worker target, with explicit Auto taking precedence", async () => {
    const claude = fakeAdapter("claude-code");
    const command = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const chat = t.repo.createChatSession({ workspaceId: t.ws.id,
      leadSelection: { mode: "pinned", primary: PINNED.fallback, fallback: null }, workerSelection: PINNED });
    const options = { chatSessionId: chat.id };
    const preview = await t.orchestrator.previewDryRun(t.ws, { ...options, prompt: "p" });
    expect(preview).toMatchObject({ selectedMembershipId: "m2", fallbackOrder: ["m1"], routing: { model: PINNED.primary.model, effort: PINNED.primary.reasoningEffort } });
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", options);
    expect(task).toMatchObject({ chatSessionId: chat.id, selectionState: { selection: PINNED, activeSlot: "primary" } });
    expect(run).toMatchObject({ membershipId: "m2", model: PINNED.primary.model, effort: PINNED.primary.reasoningEffort, selection: PINNED });
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ model: run.model, effort: run.effort }));
    const auto = { ...options, selection: { mode: "auto" } } as const;
    expect((await t.orchestrator.previewDryRun(t.ws, { ...auto, prompt: "p" })).selectedMembershipId).toBe("m1");
    const explicitAuto = await t.orchestrator.startTask(t.ws, "p", auto);
    expect(explicitAuto.run.membershipId).toBe("m1");
    expect(explicitAuto.task.selectionState?.selection).toEqual({ mode: "auto" });
  });

  it("queued tasks keep their original choice and launch options", async () => {
    const claude = fakeAdapter("claude-code");
    const command = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude], { limit: 1 });
    const chat = t.repo.createChatSession({ workspaceId: t.ws.id, workerSelection: PINNED });
    const onCreated = vi.fn();
    t.pool.acquireSlot("m2");
    const { task, run } = await t.orchestrator.startOrQueue(t.ws, "p", {
      chatSessionId: chat.id, profile: "cross_review", skipVerification: true, issueNumber: 12,
      dispatchTurnId: "turn", dispatchKey: "dispatch", onCreated
    });
    expect(run).toBeNull();
    expect(task).toMatchObject({ chatSessionId: chat.id, issueNumber: 12, selectionState: { selection: PINNED } });
    expect(onCreated).toHaveBeenCalledExactlyOnceWith(task);
    expect(t.repo.models.findDispatch(chat.id, "turn", "dispatch")).toBe(task.id);
    expect(command).not.toHaveBeenCalled();
    t.repo.models.saveChat(chat.id, { ...initialSelectionState(), revision: 1 }, { mode: "auto" }, 0);
    expect(await reconcileOnStartup(t.repo, new WorktreeManager())).toBe(0);
    const recovered = t.newOrchestrator();
    cleanups.push(() => recovered.stopAll());
    expect(recovered.waitingTasks(t.ws.id)).toEqual([{ id: task.id, options: expect.objectContaining({ profile: "cross_review", skipVerification: true, issueNumber: 12 }) }]);
    t.pool.releaseSlot("m2");
    const started = await recovered.startTask(t.ws, "p", { taskId: task.id, selection: { mode: "auto" } });
    expect(started.run).toMatchObject({ membershipId: "m2", model: PINNED.primary.model, effort: PINNED.primary.reasoningEffort });
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
    expect(t.repo.listEventsByTask(task.id).find((e) => e.type === "run.started")?.payload.skipVerification).toBe(true);
    expect(recovered.waitingTasks(t.ws.id)).toEqual([]);
  });

  it("rewind copies both targets without changing the source", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    t.pool.markCooldown("m2", 600, "429");
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await t.finished(task.id);
    const source = t.repo.getTask(task.id)!;
    const checkpoint = t.checkpointStore.listByTask(task.id)[0]!;
    expect(source.selectionState).toMatchObject({ selection: PINNED, activeSlot: "fallback" });
    t.pool.resetCooldown("m2");
    const rewound = await t.orchestrator.rewind(checkpoint.id, { prompt: "try again" });
    expect(rewound.task).toMatchObject({ parentCheckpointId: checkpoint.id, selectionState: { selection: PINNED, activeSlot: "primary" } });
    expect(rewound.run?.membershipId).toBe("m2");
    expect(t.repo.getTask(task.id)).toEqual(source);
  });

  it("uses the explicit selection when rewinding a pinned task", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await t.finished(task.id);
    const checkpoint = t.checkpointStore.listByTask(task.id)[0]!;
    const selection = { mode: "auto" } as const;
    const rewound = await t.orchestrator.rewind(checkpoint.id, { prompt: "try again", selection });
    expect(rewound.task.selectionState?.selection).toEqual(selection);
    expect(rewound.run?.membershipId).toBe("m1");
    expect(t.repo.models.readTask(task.id).selection).toEqual(PINNED);
  });

  it("keeps a note on the saved session until the model changes", async () => {
    const claude = fakeAdapter("claude-code", { thread: "claude-thread" }, 20_000);
    claude.capabilities.supportsSessionResume = true;
    const resume = vi.spyOn(claude, "buildResumeCommand");
    const fresh = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await vi.waitFor(() => expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBe("claude-thread"));
    const first = await t.orchestrator.steerTask(task.id, "keep going");
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "claude-thread", model: PINNED.primary.model, effort: "low" }));
    await vi.waitFor(() => expect(t.repo.getTaskRun(first.runId)?.externalSessionId).toBe("claude-thread"));
    const changed = { ...PINNED, primary: { ...PINNED.primary, model: "claude-sonnet-5-6" } } as const;
    const second = await t.orchestrator.steerTask(task.id, "try the new model", [], changed);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({ model: changed.primary.model, prompt: expect.stringContaining("try the new model") }));
    expect(t.repo.getTaskRun(second.runId)).toMatchObject({ externalSessionId: null, model: changed.primary.model, handoffFromRunId: first.runId });
  });

  it("rejects legacy routing fields that would bypass the Worker pin", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const chat = t.repo.createChatSession({ workspaceId: t.ws.id, workerSelection: PINNED });
    const options = { chatSessionId: chat.id, membershipId: "m1" };
    await expect(t.orchestrator.previewDryRun(t.ws, options)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(t.orchestrator.startOrQueue(t.ws, "p", options)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(t.repo.listTasks()).toEqual([]);
  });

  it("keeps a pinned permission approval pending when its account cannot run", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection: { ...PINNED, fallback: null } });
    await t.finished(task.id);
    const item = t.orchestrator.openInbox(task.id, run.id, "permission", "Permission required", "Approve this action", { fingerprint: "f" });
    t.pool.markCooldown("m2", 600, "429");
    await expect(t.orchestrator.resolveInboxItem(item.id, "approved")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(t.repo.getInboxItem(item.id)?.status).toBe("pending");
    expect(t.repo.listTaskRuns(task.id)).toHaveLength(1);
  });

  it("starts permission continuation afresh if the Codex account has moved since the prior run", async () => {
    const codex = fakeAdapter("codex-cli", { thread: THREAD });
    codex.capabilities.supportsSessionResume = true;
    const resume = vi.spyOn(codex, "buildResumeCommand");
    const fresh = vi.spyOn(codex, "buildCommand");
    const { home, retarget } = linkedCodexHome();
    const t = setup([codex, fakeAdapter("claude-code")], { codexHome: home });
    const selection = { mode: "pinned", primary: PINNED.fallback, fallback: null } as const;
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection });
    await t.finished(task.id);
    expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBe(THREAD);
    const item = t.orchestrator.openInbox(task.id, run.id, "permission", "Permission required", "Approve this action", { fingerprint: "f" });
    retarget();
    const recovered = t.newOrchestrator();
    cleanups.push(() => recovered.stopAll());

    await recovered.resolveInboxItem(item.id, "approved");

    expect(resume).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: expect.stringContaining("Approve this action") }));
    expect(t.repo.listTaskRuns(task.id).at(-1)).toMatchObject({ handoffFromRunId: run.id, membershipId: "m1" });
  });

  it("refuses a pinned start if the reserved account reaches a hard limit during preparation", async () => {
    const claude = fakeAdapter("claude-code");
    const command = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude], { limit: 1 });

    await expect(t.orchestrator.startTask(t.ws, "p", {
      selection: { ...PINNED, fallback: null },
      onCreated: () => t.pool.markCooldown("m2", 600, "429")
    })).rejects.toMatchObject({ code: "CONFLICT" });

    expect(command).not.toHaveBeenCalled();
    expect(t.pool.getState("m2")?.activeRuns).toBe(0);
    expect(t.repo.listTaskRuns(t.repo.listTasks()[0]!.id)).toEqual([]);
  });

  it("refuses a pinned start if a configured Codex home resolves to a different account during preparation", async () => {
    const codex = fakeAdapter("codex-cli");
    const command = vi.spyOn(codex, "buildCommand");
    const { home, retarget } = linkedCodexHome();
    const t = setup([codex, fakeAdapter("claude-code")], { codexHome: home });

    await expect(t.orchestrator.startTask(t.ws, "p", {
      selection: { mode: "pinned", primary: PINNED.fallback, fallback: null }, onCreated: retarget
    })).rejects.toMatchObject({ code: "CONFLICT" });

    expect(command).not.toHaveBeenCalled();
    expect(t.pool.getState("m1")?.activeRuns).toBe(0);
  });

  it("discards live quota and a session ID reported by the previous Codex account", async () => {
    const release = path.join(tmp(), "release");
    const script = `const fs = require("node:fs"); const timer = setInterval(() => {
      if (fs.existsSync(process.argv[1])) { console.log(JSON.stringify({ thread: process.argv[2], utilization: 0.9 })); clearInterval(timer); }
    }, 25);`;
    const codex = fakeAdapter("codex-cli");
    codex.buildCommand = ({ cwd }) => ({ command: process.execPath, args: ["-e", script, release, THREAD], cwd });
    const { home, retarget } = linkedCodexHome();
    const t = setup([codex, fakeAdapter("claude-code")], { codexHome: home });
    const selection = { mode: "pinned", primary: PINNED.fallback, fallback: null } as const;
    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection });

    retarget();
    t.pool.syncConfig();
    fs.writeFileSync(release, "");
    await t.finished(task.id);

    expect(t.repo.getTask(task.id)?.status).toBe("done");
    expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBeNull();
    expect(t.pool.getState("m1")!.quota).toEqual([]);
  });

  it("starts a comment fix with a changed pin from a clean context", async () => {
    const claude = fakeAdapter("claude-code", { thread: "claude-thread" });
    claude.capabilities.supportsSessionResume = true;
    const resume = vi.spyOn(claude, "buildResumeCommand");
    const fresh = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await t.finished(task.id);
    const changed = { ...PINNED, primary: { ...PINNED.primary, model: "claude-sonnet-5-6" } } as const;
    const state = t.repo.models.readTask(task.id);
    t.repo.models.saveTask(task.id, { ...initialSelectionState(changed), revision: state.revision + 1 }, state.revision);
    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix it" });
    const result = await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    expect(result.run).toMatchObject({ model: changed.primary.model, effort: changed.primary.reasoningEffort, membershipId: "m2" });
    expect(resume).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: expect.stringContaining("fix it") }));
  });

  it("moves a pinned run to its backup on a model-scoped limit without cooling the account", async () => {
    const limited: AdapterContract = {
      ...fakeAdapter("claude-code"),
      buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", "process.exitCode = 1"], cwd }),
      classifyError: () => ({ errorClass: "rate_limit", retryAfterSec: 600, matchedRule: "quota", summary: "q", modelScoped: true })
    };
    const t = setup([fakeAdapter("codex-cli"), limited]);
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await vi.waitFor(() => expect(t.repo.getTask(task.id)!.status).toBe("done"), { timeout: 40_000 });
    expect(t.repo.listTaskRuns(task.id).map((r) => r.membershipId)).toEqual(["m2", "m1"]);
    expect(t.pool.getState("m2")!.cooldownUntil).toBeNull();
  });

  it("does not use an arbitrary account after a pinned run fails", async () => {
    const limited: AdapterContract = {
      ...fakeAdapter("claude-code"),
      buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", "process.exitCode = 1"], cwd }),
      classifyError: () => ({ errorClass: "rate_limit", retryAfterSec: 600, matchedRule: "quota", summary: "q" })
    };
    const t = setup([fakeAdapter("codex-cli"), limited]);
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: { mode: "pinned", primary: PINNED.primary, fallback: null } });
    await t.finished(task.id);
    expect(t.repo.getTask(task.id)?.status).toBe("needs_approval");
    expect(t.repo.listInboxItems({ taskId: task.id, status: "pending" })).toMatchObject([{ kind: "quota_reached" }]);
    expect(t.repo.listTaskRuns(task.id)).toMatchObject([{ membershipId: "m2", status: "failed", errorClass: "rate_limit" }]);
  });
  it.each([false, true])("skips a lighter pending model on the exhausted account (unavailable backup: %s)", async (unavailable) => {
    const release = path.join(tmp(), "release");
    const claude = fakeAdapter("claude-code");
    const build = vi.spyOn(claude, "buildCommand").mockImplementationOnce(({ cwd }) => ({
      command: process.execPath, cwd, args: ["-e", `const fs = require("node:fs");
        const timer = setInterval(() => {
          if (fs.existsSync(process.argv[1])) { clearInterval(timer); process.exitCode = 1; }
        }, 25);`, release]
    }));
    claude.classifyError = () => ({ errorClass: "rate_limit", retryAfterSec: 600, matchedRule: "quota", summary: "account limit" });
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const { task } = await t.orchestrator.startTask(t.ws, "p", { selection: NEXT_PIN });
    t.orchestrator.updateSelection(task.id, { selection: PINNED, revision: task.selectionState!.revision });
    if (unavailable) t.pool.markUnavailable("m1", "missing binary");
    fs.writeFileSync(release, "");
    await t.finished(task.id);

    expect(build).toHaveBeenCalledTimes(1);
    const runs = t.repo.listTaskRuns(task.id);
    if (unavailable) {
      expect(runs).toHaveLength(1);
      expect(t.repo.getTask(task.id)?.status).toBe("needs_approval");
      expect(t.repo.models.readTask(task.id).nextSelection).toEqual(PINNED);
    } else {
      expect(runs).toMatchObject([{ membershipId: "m2", status: "failed" }, {
        membershipId: "m1", status: "completed", model: PINNED.fallback.model, effort: PINNED.fallback.reasoningEffort
      }]);
      expect(t.repo.models.readTask(task.id)).toMatchObject({ selection: PINNED, activeSlot: "fallback", nextSelection: null });
    }
  });

  it("starts a routine task on the other account before the limit is hit", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    const first = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(first.task.id);
    expect(first.run.membershipId).toBe("m1");
    expect(t.pool.getState("m1")!.quota).toMatchObject([{ usedRatio: 0.9 }]);

    const second = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(second.task.id);
    expect(second.run.membershipId).toBe("m2");
    expect(t.routed(second.task.id).accountReason).toBe("Codex Primary is near its limit, so Claude Primary takes this task.");
    expect([first, second].map((s) => t.repo.listTaskRuns(s.task.id)[0]!.errorClass)).toEqual([null, null]);
  });

  it("keeps the account the user chose", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    const chosen = await t.orchestrator.startTask(t.ws, "p", { membershipId: "m1" });
    await t.finished(chosen.task.id);
    expect(chosen.run.membershipId).toBe("m1");
    expect(t.routed(chosen.task.id).accountReason).toBeUndefined();
  });

  it("keeps the concurrency limit with two starts at once", async () => {
    const t = setup([fakeAdapter("codex-cli", {}, 20_000), fakeAdapter("claude-code", {}, 20_000)], { limit: 1 });
    const results = await Promise.allSettled([1, 2, 3].map(() => t.orchestrator.startTask(t.ws, "p")));
    expect(results.flatMap((r) => r.status === "fulfilled" ? [r.value.run.membershipId] : []).sort()).toEqual(["m1", "m2"]);
    expect(results.filter((r) => r.status === "rejected")).toMatchObject([{ reason: { code: "NO_MEMBERSHIP" } }]);
  });

  it("queues a DAG task when no account is eligible", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    t.pool.markCooldown("m1", 600, "429");
    t.pool.markCooldown("m2", 600, "429");
    const row = t.repo.createTask({ workspaceId: t.ws.id, prompt: "p", specArtifactId: "art_x" });
    await expect(t.orchestrator.startTask(t.ws, "p", { taskId: row.id })).rejects.toMatchObject({ code: "NO_MEMBERSHIP" });
    expect(t.repo.getTask(row.id)!.status).toBe("queued");
  });

  it("shows the same account in the preview", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    const preview = await t.orchestrator.previewDryRun(t.ws, { prompt: "p" });
    expect(preview.selectedMembershipId).toBe("m2");
    expect(preview.warnings).toContain("Codex Primary is near its limit, so Claude Primary takes this task.");
  });

  it("runs each codex account in its own home and reads its limits there", async () => {
    const codexHome = tmp();
    const now = new Date();
    const day = path.join(codexHome, "sessions", String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-x-${THREAD}.jsonl`), JSON.stringify({ timestamp: now.toISOString(), type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 600 } } } }) + "\n");
    const t = setup([fakeAdapter("codex-cli", { thread: THREAD }), fakeAdapter("claude-code")], { codexHome });
    const { task, run } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    expect(JSON.parse(readRunLogs(run.logPath)[0]!.line)).toMatchObject({ home: codexHome });
    expect(t.pool.getState("m1")!.quota).toMatchObject([{ window: "five_hour", usedRatio: 0.4 }]);
  });

  it("discards a closing Codex rollout after the account binding changes", async () => {
    const { home, retarget } = linkedCodexHome();
    const release = path.join(tmp(), "release");
    const codex = fakeAdapter("codex-cli");
    codex.buildCommand = ({ cwd }) => ({ command: process.execPath, cwd, args: ["-e", `
      console.log(JSON.stringify({ thread: process.argv[2] }));
      const fs = require("node:fs"); const timer = setInterval(() => fs.existsSync(process.argv[1]) && clearInterval(timer), 25);`, release, THREAD] });
    const t = setup([codex, fakeAdapter("claude-code")], { codexHome: home });
    const { task, run } = await t.orchestrator.startTask(t.ws, "p");
    await vi.waitFor(() => expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBe(THREAD));
    retarget();
    t.pool.syncConfig();
    const now = new Date();
    const day = path.join(home, "sessions", String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-x-${THREAD}.jsonl`), JSON.stringify({ timestamp: now.toISOString(), type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 90, window_minutes: 300, resets_in_seconds: 600 } } } }) + "\n");

    fs.writeFileSync(release, "");
    await t.finished(task.id);
    expect(t.repo.getTask(task.id)?.status).toBe("done");
    expect(t.pool.getState("m1")!.quota).toEqual([]);
  });

  it("forgets the reported limits on a manual reset, not when a cooldown expires", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.9 }), fakeAdapter("claude-code")]);
    await t.finished((await t.orchestrator.startTask(t.ws, "p")).task.id);
    t.repo.markProviderCooldown("m1", new Date(Date.now() - 1000).toISOString(), "429");
    expect(t.pool.getState("m1")!.quota).toHaveLength(1);
    expect(t.pool.resetCooldown("m1")!.quota).toEqual([]);
  });

  it("ends the run normally when reading usage or limits throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanups.push(() => error.mockRestore());
    const broken = () => { throw new Error("odd report"); };
    const t = setup([{ ...fakeAdapter("codex-cli"), readUsage: broken, readQuota: broken }, fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    expect(t.repo.getTask(task.id)!.status).toBe("done");
    expect(error).toHaveBeenCalled();
  });

  it("keeps no slot when routing for the chosen account throws", async () => {
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")]);
    const config = t.routingConfigLoader.getConfig();
    const tierModels = Object.defineProperty({ ...config.tierModels }, "claude-code", {
      get: () => { throw new Error("bad routing"); }
    });
    vi.spyOn(t.routingConfigLoader, "getConfig").mockReturnValue({ ...config, tierModels });
    await expect(t.orchestrator.startTask(t.ws, "p", { membershipId: "m2" })).rejects.toThrow("bad routing");
    expect(t.pool.getState("m2")!.activeRuns).toBe(0);
  });

  it("expands ~ in a codex home the same way for the CLI and its session files", () => {
    const home = path.join(os.homedir(), ".codex-two");
    const m = { adapter: "codex-cli", codexHome: "~/.codex-two" } as Parameters<typeof codexHomeOf>[0];
    expect(codexEnv(m)).toEqual({ CODEX_HOME: home });
    expect(codexHomeOf(m)).toBe(home);
    expect(codexHomeOf({ ...m, codexHome: "~" })).toBe(os.homedir());
    expect(codexHomeOf({ ...m, codexHome: "rel/~x" })).toBe(path.resolve("rel/~x"));
  });

  it("forgets the reported limits when an account moves to another codex home", () => {
    const { home, retarget } = linkedCodexHome();
    const { pool } = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")], { codexHome: home });
    pool.observeQuota("m1", [{ window: "weekly", usedRatio: 0.9, resetsAt: null, status: "ok", observedAt: new Date().toISOString() }]);
    pool.syncConfig();
    expect(pool.getState("m1")!.quota).toHaveLength(1);
    retarget();
    pool.syncConfig();
    expect(pool.getState("m1")!.quota).toEqual([]);
  });

  it("hands off a model-scoped limit without cooling the account down", async () => {
    const limited: AdapterContract = {
      ...fakeAdapter("codex-cli"),
      buildCommand: ({ cwd }) => ({ command: process.execPath, args: ["-e", "process.exitCode = 1"], cwd }),
      classifyError: () => ({ errorClass: "rate_limit", retryAfterSec: 600, matchedRule: "quota", summary: "q", modelScoped: true })
    };
    const t = setup([limited, fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await vi.waitFor(() => expect(t.repo.getTask(task.id)!.status).toBe("done"), { timeout: 40_000 });
    expect(t.repo.listTaskRuns(task.id).map((r) => r.membershipId)).toEqual(["m1", "m2"]);
    expect(t.pool.getState("m1")!.cooldownUntil).toBeNull();
  });

  it("uses the new CLI's model when a diff comment fix moves to another account", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.1 }), fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    t.pool.markCooldown("m1", 600, "429");
    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix" });
    const { run } = await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    await t.finished(task.id);
    const tier = t.routed(task.id).tier as "balanced";
    expect(run.provider).toBe("claude-code");
    expect(run.model).toBe(t.routingConfigLoader.getConfig().tierModels["claude-code"]![tier]);
  });

  it("saves score, tier and effort for every run", async () => {
    const t = setup([fakeAdapter("codex-cli", { utilization: 0.1 }), fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "p");
    await t.finished(task.id);
    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix" });
    await t.orchestrator.runDiffCommentFix(task.id, comment.id);
    await t.finished(task.id);
    const rows = t.usageRows();
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ score: expect.any(Number), tier: expect.any(String), effort: expect.any(String), input_tokens: 10 });
    expect(rows[1]).toMatchObject({ score: rows[0]!.score, tier: rows[0]!.tier });
  });
});
