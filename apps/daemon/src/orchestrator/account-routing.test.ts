import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialSelectionState, type AdapterContract } from "@acp/shared";
import { WorktreeManager } from "@acp/core";
import { reconcileOnStartup } from "./reconcile.js";
import { cleanups, fakeAdapter, linkedCodexHome, NEXT_PIN, PINNED, runCleanups, setup, THREAD, tmp } from "./account-routing.test.setup.js";

afterEach(runCleanups);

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
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")], { realGit: true });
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
    const t = setup([fakeAdapter("codex-cli"), fakeAdapter("claude-code")], { realGit: true });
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
    await vi.waitFor(() => expect(t.repo.getTaskRun(first.runId!)?.externalSessionId).toBe("claude-thread"));
    const changed = { ...PINNED, primary: { ...PINNED.primary, model: "claude-sonnet-5-6" } } as const;
    const second = await t.orchestrator.steerTask(task.id, "try the new model", [], changed);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({ model: changed.primary.model, prompt: expect.stringContaining("try the new model") }));
    expect(t.repo.getTaskRun(second.runId!)).toMatchObject({ externalSessionId: null, model: changed.primary.model, handoffFromRunId: first.runId });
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

  it("keeps the check fix prompt on fresh permission continuation after restart", async () => {
    const codex = fakeAdapter("codex-cli");
    const fresh = vi.spyOn(codex, "buildCommand");
    const t = setup([codex, fakeAdapter("claude-code")]);
    const { task } = await t.orchestrator.startTask(t.ws, "Original feature", { permissionMode: "full_auto" });
    await t.finished(task.id);
    const detail = "Fix the selected Lint check: missing import";
    const token = "ghp_" + "x".repeat(36);
    const { run } = await t.orchestrator.runFollowUp(task.id, { prompt: `${detail}\n${token}`, permissionMode: "auto_edit" });
    await t.finished(task.id);
    const item = t.orchestrator.openInbox(task.id, run.id, "permission", "Permission required", "Approve this action", { fingerprint: "f" });
    const recovered = t.newOrchestrator();
    cleanups.push(() => recovered.stopAll());

    await recovered.resolveInboxItem(item.id, "approved");

    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: expect.stringContaining(`${detail}\n[REDACTED_SECRET]`), permissionMode: "auto_edit"
    }));
    expect(fresh.mock.lastCall?.[0].prompt).not.toContain(token);
    expect(t.repo.getTask(task.id)?.prompt).toBe("Original feature");
  });

  it("starts a clean handoff when the pinned Claude account changes claudeConfigDir", async () => {
    const claude = fakeAdapter("claude-code", { thread: "claude-thread" });
    claude.capabilities.supportsSessionResume = true;
    const resume = vi.spyOn(claude, "buildResumeCommand");
    const fresh = vi.spyOn(claude, "buildCommand");
    const t = setup([fakeAdapter("codex-cli"), claude]);
    const getMembership = t.pool.getMembership.bind(t.pool);
    const account = getMembership("m2")!;
    const firstDir = tmp();
    const secondDir = tmp();
    let claudeConfigDir = firstDir;
    vi.spyOn(t.pool, "getMembership").mockImplementation((id) =>
      id === account.id ? { ...account, claudeConfigDir } : getMembership(id));

    const { task, run } = await t.orchestrator.startTask(t.ws, "p", { selection: PINNED });
    await t.finished(task.id);
    expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBe("claude-thread");
    claudeConfigDir = secondDir;

    const comment = t.repo.createDiffComment({ taskId: task.id, filePath: "README.md", startLine: 1, endLine: 1, body: "fix it" });
    const result = await t.orchestrator.runDiffCommentFix(task.id, comment.id);

    expect(resume).not.toHaveBeenCalled();
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: expect.stringContaining("fix it") }));
    expect(result.run).toMatchObject({ membershipId: account.id, handoffFromRunId: run.id });
    expect(t.repo.getTaskRun(run.id)?.externalSessionId).toBeNull();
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
});
