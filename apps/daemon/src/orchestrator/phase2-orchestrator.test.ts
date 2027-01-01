import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { isProcessAlive, killProcessTree, ProvidersConfigLoader, RoutingConfigLoader, WorktreeManager } from "@acp/core";
import type { AdapterContract, AdapterRunInput, EvidenceBundlePayload, WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { clampCliPrompt, RunOrchestrator } from "./run-orchestrator.js";
import { ProviderPool } from "./provider-pool.js";
import type { VerificationGate } from "./verification-gate.js";

// The children below exit on their own. Mock only the OS tree kill, which is
// denied by the Windows test sandbox, while exercising the real close callback.
vi.mock("@acp/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@acp/core")>(),
  killProcessTree: vi.fn(async () => {})
}));

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.clearAllMocks();
});

const emptyEvidence: EvidenceBundlePayload = { checks: [], audit: null, riskyFiles: [], diffLineCount: 0 };

function setup(firstLines: string[], nextLines: string[] = ["done"], evidence?: EvidenceBundlePayload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-phase2-"));
  const root = path.join(dir, "repo");
  const worktree = path.join(dir, "worktree");
  fs.mkdirSync(root);
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(root, "README.md"), "README parser details\n");
  fs.writeFileSync(path.join(worktree, "README.md"), "README parser details\n");
  const configPath = path.join(dir, "routing.yaml");
  fs.writeFileSync(configPath, `version: 1\ncontextTokenBudget: 6000\ncircuitBreaker: {maxRepeatedErrors: 3, maxConsecutiveToolErrors: 4, maxDiffLines: 1500}\ntierModels: {codex-cli: {fast: fast-model, balanced: balanced-model, frontier: frontier-model}}\nmatrix: [{maxScore: 10, tier: fast, effort: low}]\n`);
  const loader = new RoutingConfigLoader(configPath);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "phase2", rootPath: root, mainBranch: "main" });
  const providersPath = path.join(dir, "providers.yaml");
  fs.writeFileSync(providersPath, `version: 1\nmemberships:\n  - {id: primary, adapter: codex-cli, label: Primary, binary: ${JSON.stringify(process.execPath)}, priority: 1}\n  - {id: fallback, adapter: codex-cli, label: Fallback, binary: ${JSON.stringify(process.execPath)}, priority: 2}\nerrorRules: {}\n`);
  const providers = new ProvidersConfigLoader(providersPath);
  const pool = new ProviderPool(repo, providers);
  const worktrees = new WorktreeManager();
  vi.spyOn(worktrees, "isDirty").mockResolvedValue(false);
  const createWorktree = vi.spyOn(worktrees, "createWorktree").mockResolvedValue({ worktreePath: worktree, branchName: "acp/test" });
  const getDiff = vi.spyOn(worktrees, "getDiff").mockResolvedValue("diff --git a/README.md b/README.md\n+x");
  const hasNewCommits = vi.spyOn(worktrees, "hasNewCommits").mockResolvedValue(false);
  vi.spyOn(worktrees, "assertRemovable").mockResolvedValue({ present: true, branch: "acp/test" });
  vi.spyOn(worktrees, "removeWorktree").mockResolvedValue(undefined);
  const builds: AdapterRunInput[] = [];
  const resumes: string[] = [];
  const command = (cwd: string, lines: string[]) => ({ command: process.execPath, args: ["-e", `for (const line of ${JSON.stringify(lines)}) console.log(line);`], cwd });
  const adapter: AdapterContract = {
    id: "codex-cli", binary: process.execPath,
    capabilities: { supportsJsonStream: true, supportsMidFlightSteering: false, supportsSessionResume: true, supportsMcpInjection: false, supportsEffortFlag: true, supportsApprovalHook: false },
    buildCommand: (input) => {
      builds.push(input);
      return command(input.cwd, builds.length === 1 ? firstLines : nextLines);
    },
    buildResumeCommand: ({ cwd, sessionId }) => {
      resumes.push(sessionId);
      return command(cwd, nextLines);
    },
    parseLine: (line) => ({
      type: line.startsWith("TOOL:") ? "run.tool" : line.startsWith("ERROR:") ? "run.error" : "run.output",
      summary: line.replace(/^(?:TOOL|ERROR):/, ""),
      data: line.startsWith("TOOL:") ? { command: line.slice(5) } : {}, highSignal: true,
      externalSessionId: line === "session" ? "session-1" : undefined
    }),
    healthCheck: async () => ({ ok: true, version: "test", error: null }),
    classifyError: (text) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text })
  };
  const messages: WsServerMessage[] = [];
  const verify = vi.fn(async () => evidence ?? emptyEvidence);
  const orchestrator = new RunOrchestrator({ repo, worktreeManager: worktrees, dataDir: dir,
    routingConfigLoader: loader, resolveAdapter: () => adapter, providerPool: pool,
    verificationGate: evidence ? { run: verify } as unknown as VerificationGate : undefined,
    onBroadcast: (message) => messages.push(message) });
  cleanup.push(async () => {
    await orchestrator.stopAll();
    loader.close();
    providers.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { adapter, repo, workspace, orchestrator, builds, resumes, verify, messages, pool, getDiff, hasNewCommits, createWorktree };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 40_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the task transition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("Phase 2 orchestrator", () => {
  it("clamps the final prompt to 24,000 characters, including custom limits", () => {
    expect(clampCliPrompt("x".repeat(30_000))).toHaveLength(24_000);
    expect(clampCliPrompt("short")).toBe("short");
    expect(clampCliPrompt("x".repeat(100), 12)).toBe("x".repeat(12));
    expect(clampCliPrompt('"'.repeat(30_000)).length).toBeLessThan(24_000);
  });

  it("pauses and stops the run without failing, handing off or verifying; resumes the same approved action", async () => {
    const action = "TOOL:rm -rf ./important";
    const h = setup(["session", action], [action, "done"], emptyEvidence);
    const { task } = await h.orchestrator.startTask(h.workspace, "inspect README.md");
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.status === "stopped");
    expect(h.repo.getTask(task.id)?.status).toBe("needs_approval");
    expect(h.verify).not.toHaveBeenCalled();
    expect(killProcessTree).toHaveBeenCalled();
    expect(h.pool.getState("primary")?.activeRuns).toBe(0);
    expect(h.pool.getState("fallback")?.activeRuns).toBe(0);
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(1);
    const item = h.repo.listInboxItems({ taskId: task.id })[0]!;
    expect(item).toMatchObject({ kind: "permission", status: "pending", payload: { fingerprint: expect.any(String) } });
    expect(h.messages.some((m) => m.kind === "inbox.updated" && m.item.id === item.id)).toBe(true);
    h.pool.acquireSlot("primary");
    h.pool.acquireSlot("fallback");
    try {
      await expect(h.orchestrator.resolveInboxItem(item.id, "approved")).rejects.toThrow("No eligible provider membership");
      expect(h.repo.getInboxItem(item.id)?.status).toBe("pending");
    } finally {
      h.pool.releaseSlot("primary");
      h.pool.releaseSlot("fallback");
    }
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    await waitFor(() => h.repo.getTask(task.id)?.status === "ready_to_merge");
    expect(h.resumes).toEqual(["session-1"]);
    expect(h.repo.listInboxItems({ taskId: task.id })).toHaveLength(1);
    expect(h.repo.listTaskRuns(task.id)).toHaveLength(2);
    expect(h.messages.filter((m) => m.kind === "task.updated" && m.task.status === "failed")).toEqual([]);
    expect(h.verify).toHaveBeenCalledTimes(1);
    await expect(h.orchestrator.resolveInboxItem(item.id, "approved")).rejects.toMatchObject({ code: "CONFLICT" });
  }, 20_000);

  it("records the effort a model really runs with but keeps the requested one for later launches", async () => {
    const h = setup(["done"]);
    h.adapter.effectiveEffort = (model, effort) => model === "fast-model" && effort === "max" ? "xhigh" : effort;
    const { task } = await h.orchestrator.startTask(h.workspace, "fix README.md parser", { override: { tier: "fast", effort: "max" } });
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.repo.listTaskRuns(task.id)[0]).toMatchObject({ effort: "xhigh" });
    // A handoff to another adapter reads the launch input's source, which must not carry this adapter's cap.
    expect(h.builds[0]).toMatchObject({ effort: "max" });
    const preview = await h.orchestrator.previewDryRun(h.workspace, { prompt: "fix README.md parser", override: { tier: "fast", effort: "max" } });
    expect(preview.routing).toMatchObject({ effort: "xhigh", rationale: expect.arrayContaining(["max effort is not available on fast-model, so it runs as xhigh."]) });
  }, 20_000);

  it("uses a fresh Clean Handoff and escalates model tier and effort for repeated logic errors", async () => {
    const h = setup(["session", ...Array(3).fill("ERROR:incorrect result")]);
    const { task } = await h.orchestrator.startTask(h.workspace, "fix README.md parser", { override: { tier: "fast", effort: "low" } });
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.status === "stopped");
    const item = h.repo.listInboxItems({ taskId: task.id })[0]!;
    expect(item.kind).toBe("doom_loop");
    expect(h.repo.getTask(task.id)?.status).toBe("needs_approval");
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.resumes).toEqual([]);
    expect(h.builds[1]).toMatchObject({ prompt: expect.stringContaining("Clean Handoff"), model: "balanced-model", effort: "medium" });
    expect(h.repo.listTaskRuns(task.id)[1]).toMatchObject({ model: "balanced-model", effort: "medium", handoffFromRunId: item.runId });
  }, 20_000);

  it("compiles broader context for a context-error continuation", async () => {
    const h = setup(["session", ...Array(3).fill("ERROR:context window exceeded")]);
    const { task } = await h.orchestrator.startTask(h.workspace, "fix README.md parser");
    await waitFor(() => h.repo.listTaskRuns(task.id)[0]?.status === "stopped");
    await h.orchestrator.resolveInboxItem(h.repo.listInboxItems({ taskId: task.id })[0]!.id, "approved");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.resumes).toEqual([]);
    expect(h.builds[1]?.prompt).toContain("Clean Handoff");
    expect(h.repo.listEventsByTask(task.id).filter((event) => event.type === "context.compiled").at(-1)?.payload.budgetTokens).toBe(8000);
  }, 20_000);

  it("previews routing, persists the override, emits context events and stores verification artifacts", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    const override = { tier: "frontier", effort: "high" } as const;
    const record = vi.fn();
    (h.orchestrator as unknown as { deps: { playbooks: unknown } }).deps.playbooks = { record };
    const preview = await h.orchestrator.previewDryRun(h.workspace, { prompt: "inspect README.md", override });
    expect(preview.routing).toMatchObject({ ...override, model: "frontier-model", overridden: true });
    expect(preview.contextSummary?.budgetTokens).toBe(6000);
    const { task, run } = await h.orchestrator.startTask(h.workspace, "inspect README.md", { override, skipVerification: true });
    expect(run).toMatchObject({ model: "frontier-model", effort: "high" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "ready_to_merge");
    expect(h.verify).toHaveBeenCalledWith(expect.objectContaining({ skipVerification: true }));
    expect(h.repo.listEventsByTask(task.id).map((e) => e.type)).toEqual(expect.arrayContaining(["routing.selected", "context.compiled", "verification.completed"]));
    expect(h.repo.listArtifactsByTask(task.id)).toHaveLength(1);
    const artifact = await h.orchestrator.runManualVerify(task.id);
    expect(artifact.kind).toBe("evidence_bundle");
    expect(h.repo.listArtifactsByTask(task.id)).toHaveLength(2);
    expect(h.verify).toHaveBeenLastCalledWith(expect.objectContaining({ skipVerification: false }));
    expect(record).toHaveBeenCalledTimes(2); // the run's own checks and the manual ones
  }, 20_000);

  async function readyTask() {
    const h = setup(["done"], undefined, emptyEvidence);
    const { task } = await h.orchestrator.startTask(h.workspace, "inspect README.md");
    await waitFor(() => h.repo.getTask(task.id)?.status === "ready_to_merge");

    const check = async () => {
      h.verify.mockResolvedValueOnce({
        ...emptyEvidence,
        diffLineCount: 1,
        audit: {
          reviewerMembershipId: null,
          reviewerAdapter: null,
          sameMembershipFallback: false,
          summary: "bad",
          findings: [{ severity: "high", summary: "bad" }],
        },
      });
      await h.orchestrator.runManualVerify(task.id);
      expect(h.repo.getTask(task.id)!.status).toBe("needs_approval");
      return h.repo.listInboxItems({ taskId: task.id, status: "pending" });
    };
    return { h, id: task.id, check };
  }

  it("a manual check with a serious finding takes a ready task back to approval", async () => {
    const { check } = await readyTask();
    const pending = await check();
    expect(pending.map((item) => item.kind)).toEqual(["verification_failed"]);
  }, 20_000);

  it("a manual check takes a queued task out of the merge queue", async () => {
    const { h, id, check } = await readyTask();
    h.repo.setMergeQueuedAt(id, new Date().toISOString());
    await check();
    expect(h.repo.getTask(id)!.mergeQueuedAt).toBeFalsy();
  }, 20_000);

  it("a second failing check opens no second request", async () => {
    const { check } = await readyTask();
    await check();
    const pending = await check();
    expect(pending).toHaveLength(1);
  }, 20_000);

  it("does not keep a failing result whose approval request could not be written", async () => {
    const { h, id, check } = await readyTask();
    const bundles = () => h.repo.listArtifactsByTask(id).filter((artifact) => artifact.kind === "evidence_bundle").length;
    const before = bundles();
    vi.spyOn(h.repo, "createInboxItem").mockImplementationOnce(() => { throw new Error("disk full"); });
    await expect(check()).rejects.toThrow("disk full");
    expect(bundles()).toBe(before);
    expect(h.repo.getTask(id)!.status).toBe("ready_to_merge");
  }, 20_000);

  it("accepting the request makes the task ready again", async () => {
    const { h, id, check } = await readyTask();
    const [item] = await check();
    await h.orchestrator.resolveInboxItem(item!.id, "approved");
    expect(h.repo.getTask(id)!.status).toBe("ready_to_merge");
  }, 20_000);

  it("finishes a read-only task that changed nothing without verification or a merge and frees its worktree and port", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    const { task } = await h.orchestrator.startTask(h.workspace, "tour of README.md", { profile: "cross_review" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.messages.filter((m) => m.kind === "task.updated" && m.task.status === "ready_to_merge")).toEqual([]);
    await waitFor(() => h.repo.getTask(task.id)?.worktreePath === null);
    expect(h.repo.listPortBases()).toEqual([]);
  }, 20_000);

  it("requires approval when verification reports a high finding", async () => {
    const h = setup(["done"], undefined, { ...emptyEvidence, audit: { reviewerMembershipId: "audit", reviewerAdapter: "claude-code", sameMembershipFallback: false, summary: "risk", findings: [{ severity: "high", summary: "bug" }] } });
    const { task } = await h.orchestrator.startTask(h.workspace, "review parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    const item = h.repo.listInboxItems({ taskId: task.id })[0]!;
    expect(item.kind).toBe("verification_failed");
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("ready_to_merge");
    expect(h.builds).toHaveLength(1);
  }, 20_000);

  it("fails a run that changed nothing and says why", async () => {
    // A headless agent that is denied a permission can end cleanly without touching a file.
    const h = setup(["done"], ["done"], emptyEvidence);
    h.getDiff.mockResolvedValue("");
    const { task } = await h.orchestrator.startTask(h.workspace, "Fix parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "failed");
    expect(h.repo.getTask(task.id)).toMatchObject({
      failureCode: "NO_CHANGES_PRODUCED", failureReason: "The worker finished without changing any files."
    });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.repo.listInboxItems({ taskId: task.id })).toEqual([]);
    expect(h.repo.listArtifactsByTask(task.id).at(-1)?.payload).toMatchObject({
      diffLineCount: 0, failure: { failureCode: "NO_CHANGES_PRODUCED" }, ranWith: { provider: "codex-cli", accountId: "primary" }
    });
    expect(h.messages.filter((m) => m.kind === "task.updated" && m.task.status === "ready_to_merge")).toEqual([]);
  }, 20_000);

  it("keeps the worktree for an empty Ask cross-review", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    const { task } = await h.orchestrator.startTask(h.workspace, "review README.md", { profile: "cross_review", permissionMode: "ask" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    await h.orchestrator.stopAll();
    expect(h.repo.getTask(task.id)?.worktreePath).not.toBeNull();
  });

  it("finishes a report task that changed nothing and keeps its folder", async () => {
    const message = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const h = setup([message("I will inspect the parser"), message("The parser skips blanks. test@example.com " + "x".repeat(5000)),
      JSON.stringify({ type: "turn.completed" })], undefined, emptyEvidence);
    h.adapter.parseLine = getAdapter("codex-cli").parseLine;
    h.getDiff.mockResolvedValue("");
    const { task, run } = await h.orchestrator.startTask(h.workspace, "explain README.md", { profile: "report" });
    await waitFor(() => ["done", "failed"].includes(h.repo.getTask(task.id)!.status));
    expect(h.repo.getTask(task.id)).toMatchObject({ status: "done", worktreePath: expect.any(String) });
    expect(h.repo.getTask(task.id)?.failureCode).toBeUndefined();
    expect(h.verify).not.toHaveBeenCalled();
    const answer = h.repo.getTaskRun(run.id)?.summary;
    expect(answer).toMatch(/^The parser skips blanks\./);
    expect(answer).not.toContain("test@example.com");
    expect(answer?.length).toBeLessThanOrEqual(4000);
  });

  it.each([
    ["claude-code", { type: "result", result: "Claude answer" }, "Claude answer"],
    ["antigravity-cli", { event: "result", result: { status: "SUCCESS", response: "Antigravity answer" } }, "Antigravity answer"]
  ] as const)("saves the %s final Report answer", async (provider, result, answer) => {
    const h = setup([JSON.stringify(result)], undefined, emptyEvidence);
    h.adapter.parseLine = getAdapter(provider).parseLine;
    h.getDiff.mockResolvedValue("");
    const { task, run } = await h.orchestrator.startTask(h.workspace, "explain README.md", { profile: "report" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.repo.getTaskRun(run.id)?.summary).toBe(answer);
  });

  it("verifies a report task that wrote a file", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    const { task } = await h.orchestrator.startTask(h.workspace, "write README.md", { profile: "report" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "ready_to_merge");
    expect(h.verify).toHaveBeenCalledTimes(1);
  });

  it("finishes a task in read-only permission mode that changed nothing", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    const { task } = await h.orchestrator.startTask(h.workspace, "explain README.md", { permissionMode: "ask" });
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    expect(h.repo.getTask(task.id)?.failureCode).toBeUndefined();
    // The folder may hold ignored files of the user's, so only they delete it.
    await h.orchestrator.stopAll();
    expect(h.repo.getTask(task.id)?.worktreePath).not.toBeNull();
    expect(h.repo.listPortBases()).toEqual([]);
  }, 20_000);

  it.each(["quick_fix", "report"] as const)("verifies %s with writable attachments and requires approval without a merge", async (profile) => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    // The real path: a folder reached through a link (/var on macOS) is skipped.
    const notes = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp-notes-")));
    cleanup.unshift(async () => fs.rmSync(notes, { recursive: true, force: true }));
    h.repo.updateWorkspaceAttachedFolders(h.workspace.id, [{ id: "notes", label: "Notes", path: notes, access: "read-write" }]);
    (h.adapter as { id: string }).id = "claude-code";
    const workspace = h.repo.getWorkspace(h.workspace.id)!;
    const { task } = await h.orchestrator.startTask(workspace, "write the notes", { profile });
    expect(h.builds[0]?.writableDirs).toEqual([notes]);
    h.repo.updateWorkspaceAttachedFolders(workspace.id, []);
    await waitFor(() => ["done", "failed", "needs_approval"].includes(h.repo.getTask(task.id)!.status));
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.repo.getTask(task.id)?.status).toBe("needs_approval");
    expect(h.repo.getTask(task.id)?.failureCode).toBeUndefined();
    await h.orchestrator.resolveInboxItem(h.repo.listInboxItems({ taskId: task.id, status: "pending" })[0]!.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("done");
  }, 20_000);

  it.each([
    ["the worktree was edited while the approval waited", () => Promise.resolve("diff --git a/README.md b/README.md\n+x")],
    ["the diff is too large to read", () => Promise.reject(new Error("stdout maxBuffer length exceeded"))]
  ])("offers a merge on approval when %s", async (_name, later) => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    h.hasNewCommits.mockResolvedValue(true);
    const { task } = await h.orchestrator.startTask(h.workspace, "Fix parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    h.getDiff.mockImplementation(later);
    await h.orchestrator.resolveInboxItem(h.repo.listInboxItems({ taskId: task.id, status: "pending" })[0]!.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("ready_to_merge");
  });

  it("checks for an empty diff again when approving failed verification", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.verify.mockRejectedValue(new Error("verification unavailable"));
    const { task } = await h.orchestrator.startTask(h.workspace, "Fix parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    const item = h.repo.listInboxItems({ taskId: task.id, status: "pending" })[0]!;
    h.getDiff.mockResolvedValue("");
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("done");
    expect(h.repo.listPortBases()).toEqual([]);
  });

  it("closes an empty diff even when verification threw before approval", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.getDiff.mockResolvedValue("");
    h.hasNewCommits.mockResolvedValue(true);
    h.verify.mockRejectedValue(new Error("verification unavailable"));
    const { task } = await h.orchestrator.startTask(h.workspace, "Fix parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    const item = h.repo.listInboxItems({ taskId: task.id, status: "pending" })[0]!;
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("done");
  });

  it("keeps protected file names out of the failure", async () => {
    const h = setup(["done"]);
    h.createWorktree.mockRejectedValue(Object.assign(new Error("dirty"), { code: "REPO_DIRTY", files: [".env", "a.ts"], fileCount: 2 }));
    await expect(h.orchestrator.startTask(h.workspace, "fix README.md parser")).rejects.toThrow("dirty");
    expect(h.repo.listTasks()[0]).toMatchObject({ failureFiles: ["a.ts"], failureFileCount: 2 });
  }, 20_000);

  it("records which account and model a quick fix really ran on", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    const { task } = await h.orchestrator.startTask(h.workspace, "fix README.md parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "ready_to_merge");
    const stored = h.repo.getTask(task.id)!;
    expect(stored).toMatchObject({ profile: "quick_fix", provider: "codex-cli", accountId: "primary", accountLabel: "Primary" });
    expect(stored.model).toBe(h.repo.listTaskRuns(task.id)[0]!.model ?? undefined);
    expect(h.repo.listArtifactsByTask(task.id).at(-1)?.payload).toMatchObject({
      ranWith: { provider: "codex-cli", accountId: "primary", accountLabel: "Primary" }
    });
  }, 20_000);

  it("records why the work folder could not be made", async () => {
    const h = setup(["done"]);
    h.createWorktree.mockRejectedValue(Object.assign(new Error("dirty"), { code: "REPO_DIRTY", files: ["a.ts"], fileCount: 3 }));
    await expect(h.orchestrator.startTask(h.workspace, "fix README.md parser")).rejects.toThrow("dirty");
    expect(h.repo.listTasks()[0]).toMatchObject({
      status: "failed", runCount: 0, failureCode: "REPO_DIRTY",
      failureReason: "Commit, stash, or ignore uncommitted changes before starting a task.",
      failureFiles: ["a.ts"], failureFileCount: 3
    });
  }, 20_000);

  it("shows why a waiting task is held back and forgets it once the task runs", async () => {
    const h = setup(["done"], undefined, emptyEvidence);
    h.createWorktree.mockRejectedValueOnce(Object.assign(new Error("dirty"), { code: "REPO_DIRTY", files: ["a.ts"], fileCount: 1 }));
    const queued = h.repo.createTask({ workspaceId: h.workspace.id, prompt: "fix README.md parser" });
    await expect(h.orchestrator.startTask(h.workspace, queued.prompt, { taskId: queued.id })).rejects.toThrow("dirty");
    expect(h.repo.getTask(queued.id)).toMatchObject({ status: "queued", failureCode: "REPO_DIRTY" });
    await h.orchestrator.startTask(h.workspace, queued.prompt, { taskId: queued.id });
    expect(h.repo.getTask(queued.id)?.failureCode).toBeUndefined();
  }, 20_000);

  it("asks before calling a run whose commits add up to nothing ready to merge", async () => {
    // A headless agent that is denied a permission can end cleanly without touching a file.
    const h = setup(["done"], ["done"], emptyEvidence);
    h.getDiff.mockResolvedValue("");
    h.hasNewCommits.mockResolvedValue(true);
    const { task } = await h.orchestrator.startTask(h.workspace, "Fix parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    const item = h.repo.listInboxItems({ taskId: task.id, status: "pending" })[0]!;
    expect(item.kind).toBe("verification_failed");
    expect(item.payload.noChanges).toBe(true);
    expect(h.messages.filter((m) => m.kind === "task.updated" && m.task.status === "ready_to_merge")).toEqual([]);
    await h.orchestrator.resolveInboxItem(item.id, "approved");
    expect(h.repo.getTask(task.id)?.status).toBe("done");
  });

  it("opens a doom-loop inbox for a diff exceeding the configured limit", async () => {
    const h = setup(["done"], undefined, { ...emptyEvidence, diffLineCount: 1501 });
    const { task } = await h.orchestrator.startTask(h.workspace, "change the parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "needs_approval");
    expect(h.repo.listInboxItems({ taskId: task.id })[0]).toMatchObject({ kind: "doom_loop", payload: { reason: "diff_line_limit" } });
    expect(h.repo.listArtifactsByTask(task.id)).toHaveLength(1);
  }, 20_000);

  it("finishes a run whose leftover helper still holds its output, and ends the helper", async () => {
    const h = setup([]);
    // Detached on Windows only, or Node takes the helper down with itself; elsewhere it must stay in the run's group.
    const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "inherit", detached: process.platform === "win32" }); c.unref(); console.log("HELPER " + c.pid);`;
    h.adapter.buildCommand = ({ cwd }) => ({ command: process.execPath, args: ["-e", script], cwd });
    const { task } = await h.orchestrator.startTask(h.workspace, "fix README.md parser");
    await waitFor(() => h.repo.getTask(task.id)?.status === "done");
    const output = h.messages.map((m) => JSON.stringify(m)).join("\n");
    const helper = Number(/HELPER (\d+)/.exec(output)?.[1]);
    expect(helper).toBeGreaterThan(0);
    await waitFor(() => !isProcessAlive(helper));
  }, 20_000);
});
