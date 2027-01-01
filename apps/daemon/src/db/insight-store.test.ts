import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NO_VERDICT_FINDING, ProvidersFileSchema, type ModelSelection, type QuotaWindow } from "@acp/shared";
import { openDatabase } from "./connection.js";
import { InsightStore } from "./insight-store.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const tmpDirs: string[] = [];
const databases: ReturnType<typeof openDatabase>[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function openTempDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-insight-"));
  tmpDirs.push(dir);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  databases.push(db);
  return { dir, db };
}

function openStore() {
  const { dir, db } = openTempDatabase();
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const ws = repo.createWorkspace({ name: "demo", rootPath: dir });
  const task = repo.createTask({ workspaceId: ws.id, prompt: "First" });
  const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: 1, logPath: "r.jsonl" });
  return { db, repo, ws, task, run, store: new InsightStore(db) };
}

const count = (db: ReturnType<typeof openDatabase>, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

const window = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  window: "five_hour", usedRatio: 0.5, resetsAt: "2026-12-25T15:00:00.000Z",
  status: "ok", observedAt: "2026-12-25T10:00:00.000Z", ...overrides
});

const usage = (row: unknown) => row as Record<string, unknown>;

describe("InsightStore", () => {
  it("migrates 007 to 008 and keeps existing tasks", () => {
    const { dir, db } = openTempDatabase();
    for (const file of ["001_init", "002_phase1a", "003_phase1b", "004_phase2", "005_phase3a", "006_phase3b", "007_checkpoints"]) {
      db.exec(fs.readFileSync(new URL(`./migrations/${file}.sql`, import.meta.url), "utf8"));
    }
    db.pragma("user_version = 7");
    const now = "2026-12-25T06:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("ws-old", "Old", dir, now, now);
    db.prepare("INSERT INTO tasks (id, workspace_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("task-old", "ws-old", "Old task", "done", now, now);
    const before = db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old");

    runMigrations(db);
    runMigrations(db);

    expect(db.pragma("user_version", { simple: true })).toBe(28);
    expect(db.prepare("SELECT * FROM tasks WHERE id = ?").get("task-old")).toEqual({ ...usage(before), issue_number: null, pr_number: null, pr_url: null, branch_pushed: 0,
        selection_state_json: null, continuation_json: null, dispatch_turn_id: null, dispatch_key: null, queued_start_json: null, permission_mode: "auto_edit", failure_json: null, ran_with_json: null, denied_json: null, pr_head_branch: null, pr_head_oid: null, pr_published_oid: null, archived_at: null, base_branch: "main" });
    expect(new InsightStore(db).listQuota("m1")).toEqual([]);
  });

  it("replaces the snapshot of the same window", () => {
    const { store } = openStore();
    store.saveQuota("m1", window());
    store.saveQuota("m1", window({ window: "weekly", usedRatio: null, resetsAt: null }));
    store.saveQuota("m1", window({ usedRatio: 0.9, status: "warning" }));
    store.saveQuota("m2", window());

    expect(store.listQuota("m1")).toEqual([
      window({ usedRatio: 0.9, status: "warning" }),
      window({ window: "weekly", usedRatio: null, resetsAt: null })
    ]);
  });

  it("keeps the newer snapshot when an older one arrives late", () => {
    const { store } = openStore();
    store.saveQuota("m1", window({ usedRatio: 0.9 }));
    store.saveQuota("m1", window({ usedRatio: 0.1, observedAt: "2026-12-25T09:00:00.000Z" }));
    expect(store.listQuota("m1")).toEqual([window({ usedRatio: 0.9 })]);
  });

  describe("sessionUsage", () => {
    const first = { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 };
    const next = { inputTokens: 16, cachedInputTokens: 5, outputTokens: 7 };
    const delta = { inputTokens: 6, cachedInputTokens: 3, outputTokens: 4 };

    it("counts a fresh total, then growth, then zero for a duplicate", () => {
      const { store } = openStore();
      expect(store.sessionUsage("codex-cli", "s", first, false)).toEqual(first);
      expect(store.sessionUsage("codex-cli", "s", next, true)).toEqual(delta);
      expect(store.sessionUsage("codex-cli", "s", next, true)).toEqual({
        inputTokens: 0, cachedInputTokens: 0, outputTokens: 0
      });
    });

    it("starts a baseline without counting unknown history on resume", () => {
      const { db, store } = openStore();
      expect(store.sessionUsage("codex-cli", "s", first, true)).toBeNull();
      expect(new InsightStore(db).sessionUsage("codex-cli", "s", next, true)).toEqual(delta);
    });

    it.each(["inputTokens", "cachedInputTokens", "outputTokens"] as const)(
      "counts the full total when %s drops", (field) => {
        const { store } = openStore();
        store.sessionUsage("codex-cli", "s", { ...first, [field]: next[field] + 1 }, false);
        expect(store.sessionUsage("codex-cli", "s", next, true)).toEqual(next);
      }
    );

    it("isolates baselines by adapter and session", () => {
      const { store } = openStore();
      store.sessionUsage("codex-cli", "s", first, false);
      expect(store.sessionUsage("antigravity-cli", "s", next, false)).toEqual(next);
      expect(store.sessionUsage("codex-cli", "other", next, false)).toEqual(next);
      expect(store.sessionUsage("codex-cli", "s", next, true)).toEqual(delta);
    });
  });

  it("adds up usage of a run", () => {
    const { db, run, store } = openStore();
    store.addRunUsage(run.id, { inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 });
    store.addRunUsage(run.id, { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1 });
    expect(usage(db.prepare("SELECT * FROM run_usage").get())).toMatchObject({
      run_id: run.id, input_tokens: 11, cached_input_tokens: 3, output_tokens: 4
    });
  });

  it("adds up a chat's own tokens and its tasks', and says when a run reported none", () => {
    const { repo, ws, store } = openStore();
    const chat = repo.createChatSession({ workspaceId: ws.id, membershipId: "m1" });
    const task = repo.createTask({ workspaceId: ws.id, prompt: "Fix it\nlong detail", chatSessionId: chat.id });
    const first = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", membershipId: "m1", pid: 1, logPath: "a" });
    repo.createTaskRun({ taskId: task.id, provider: "codex-cli", membershipId: "m1", pid: 2, logPath: "b" });
    const worker = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 7 };
    store.addRunUsage(first.id, worker);
    store.addChatUsage(chat.id, { inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 });
    store.addChatUsage(chat.id, { inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 });
    store.addChatUsage(chat.id, null);

    expect(store.chatUsage(chat.id)).toEqual({
      lead: { turns: 3, reportedTurns: 2, usage: { inputTokens: 2, cachedInputTokens: 4, outputTokens: 6 } },
      tasks: [{ taskId: task.id, title: "Fix it", runs: 2, reportedRuns: 1, usage: worker }]
    });
    expect(store.chatUsage("chat_none")).toEqual({ lead: null, tasks: [] });
    expect(store.listUsageTotals("2000-01-01T00:00:00.000Z")).toMatchObject([
      { membershipId: "m1", runs: 2, usage: worker }
    ]);
  });

  it("records usage before the routing is saved", () => {
    const { db, run, store } = openStore();
    store.addRunUsage(run.id, { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 });
    expect(usage(db.prepare("SELECT * FROM run_usage").get())).toEqual({
      run_id: run.id, score: null, tier: null, effort: null,
      input_tokens: 5, cached_input_tokens: 0, output_tokens: 1
    });
  });

  it("keeps the usage when the routing is saved afterwards", () => {
    const { db, run, store } = openStore();
    store.addRunUsage(run.id, { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 });
    store.saveRunRouting(run.id, { score: 4, tier: "balanced", effort: "high" });
    expect(usage(db.prepare("SELECT * FROM run_usage").get())).toEqual({
      run_id: run.id, score: 4, tier: "balanced", effort: "high",
      input_tokens: 5, cached_input_tokens: 0, output_tokens: 1
    });
  });

  it("lists failures that repeat across tasks until they are handled", () => {
    const { repo, ws, task, store } = openStore();
    const other = repo.createTask({ workspaceId: ws.id, prompt: "Second" });
    const failure = { workspaceId: ws.id, signature: "abc", title: "test failed", sample: "boom" };
    store.addFailure({ ...failure, taskId: task.id });
    store.addFailure({ ...failure, taskId: task.id });
    expect(store.listRepeated(ws.id, 2)).toEqual([]);
    store.addFailure({ ...failure, taskId: other.id });
    expect(store.listRepeated(ws.id, 2)).toEqual([{ signature: "abc", title: "test failed", sample: "boom", taskCount: 2 }]);
    store.setPlaybook(ws.id, "abc", "dismissed", null);
    expect(store.listRepeated(ws.id, 2)).toEqual([]);
    store.setPlaybook(ws.id, "abc", "saved", "notes");
    expect(store.listRepeated(ws.id, 2)).toEqual([]);
  });

  it("deletes facts with their task", () => {
    const { db, ws, task, run, store } = openStore();
    store.addRunUsage(run.id, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });
    store.addFailure({ workspaceId: ws.id, taskId: task.id, signature: "abc", title: "t", sample: "s" });
    db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
    expect(count(db, "run_usage")).toBe(0);
    expect(count(db, "failure_signatures")).toBe(0);
  });

  it("lists how the first run of each task went", () => {
    const { db, store } = openStore();
    const repo = new DaemonRepository(db);
    const workspace = repo.createWorkspace({ name: "facts", rootPath: "/facts" });
    const first = (patch: { status?: "completed" | "failed" | "stopped"; errorClass?: "rate_limit"; exitCode?: number | null; check?: boolean | null } = {}) => {
      const task = repo.createTask({ workspaceId: workspace.id, prompt: "p" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "log", membershipId: "m1" });
      store.saveRunRouting(run.id, { score: 5, tier: "balanced", effort: "medium" });
      store.addRunUsage(run.id, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0 });
      repo.finishTaskRun(run.id, patch.status ?? "completed", patch.exitCode === undefined ? 0 : patch.exitCode, { errorClass: patch.errorClass });
      if (patch.check !== null) {
        repo.createArtifact({ taskId: task.id, runId: run.id, kind: "evidence_bundle", title: "e",
          payload: { checks: [{ ok: patch.check ?? true }], audit: null } });
      }
      return { task, run };
    };
    const passed = first();
    const failedCheck = first({ check: false });
    const commented = first();
    repo.createDiffComment({ taskId: commented.task.id, filePath: "a", startLine: 1, endLine: 1, body: "no" });
    const fixed = first();
    repo.createTaskRun({ taskId: fixed.task.id, provider: "codex-cli", pid: null, logPath: "log" });
    first({ status: "failed", errorClass: "rate_limit" });
    first({ status: "failed", exitCode: null });
    first({ check: null });
    const stopped = first({ status: "stopped", check: null });
    repo.appendEvent({ taskId: stopped.task.id, runId: stopped.run.id, type: "run.stopped", payload: { by: "user" }, logOffset: null });

    const facts = store.listRunFacts("2000-01-01T00:00:00.000Z");
    expect(Object.fromEntries(facts.map((fact) => [fact.taskId, fact.passedFirstTime]))).toEqual({
      [passed.task.id]: true, [failedCheck.task.id]: false, [commented.task.id]: false, [fixed.task.id]: false
    });
    expect(facts[0]).toMatchObject({ adapter: "codex-cli", score: 5, tier: "balanced", effort: "medium", units: 1 });
    expect(store.listRunFacts("2999-01-01T00:00:00.000Z")).toEqual([]);
    expect(store.listUsageTotals("2000-01-01T00:00:00.000Z")).toEqual([
      { membershipId: "m1", runs: 8, units: 8, usage: { inputTokens: 8000, cachedInputTokens: 0, outputTokens: 0 } }
    ]);
  });

  it("excludes pinned runs from routing facts while counting their usage", () => {
    const { repo, store, ws } = openStore();
    const judgedRun = (selection: ModelSelection) => {
      const task = repo.createTask({ workspaceId: ws.id, prompt: "p" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", membershipId: "one", pid: null, logPath: "log", selection });
      store.saveRunRouting(run.id, { score: 5, tier: "balanced", effort: "medium" });
      store.addRunUsage(run.id, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0 });
      repo.finishTaskRun(run.id, "completed", 0, {});
      repo.createArtifact({ taskId: task.id, runId: run.id, kind: "evidence_bundle", title: "e", payload: { checks: [{ ok: true }], audit: null } });
      return task.id;
    };
    judgedRun({ mode: "pinned", primary: { accountId: "one", model: "gpt-6-luna", reasoningEffort: "high" }, fallback: null });
    const auto = judgedRun({ mode: "auto" });
    const since = "2000-01-01T00:00:00.000Z";
    expect(store.listRunFacts(since).map((fact) => fact.taskId)).toEqual([auto]);
    expect(store.listUsageTotals(since)).toEqual([
      { membershipId: "one", runs: 2, units: 2, usage: { inputTokens: 2000, cachedInputTokens: 0, outputTokens: 0 } }
    ]);
  });

  /** Tasks with one completed run each, for the cases below. */
  function judged() {
    const { db, store } = openStore();
    const repo = new DaemonRepository(db);
    const workspace = repo.createWorkspace({ name: "judged", rootPath: "/judged" });
    const add = (evidence: { checks: { ok: boolean }[]; audit: unknown }, skipVerification = false) => {
      const task = repo.createTask({ workspaceId: workspace.id, prompt: "p" });
      const run = repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "log" });
      store.saveRunRouting(run.id, { score: 5, tier: "balanced", effort: "medium" });
      repo.appendEvent({ taskId: task.id, runId: run.id, type: "run.started", payload: { skipVerification }, logOffset: null });
      repo.finishTaskRun(run.id, "completed", 0, {});
      repo.createArtifact({ taskId: task.id, runId: run.id, kind: "evidence_bundle", title: "e", payload: evidence });
      return { task, run };
    };
    const verdicts = () => Object.fromEntries(store.listRunFacts("2000-01-01T00:00:00.000Z").map((f) => [f.taskId, f.passedFirstTime]));
    return { repo, add, verdicts };
  }
  const noVerdict = (summary: string, reviewerMembershipId: string | null) =>
    ({ reviewerMembershipId, summary, findings: [{ severity: "high", summary }] });

  it("counts a merge the user only has to retry as no fix run", () => {
    const { repo, add, verdicts } = judged();
    const { task, run } = add({ checks: [{ ok: true }], audit: null });
    repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "log" });
    const item = repo.createInboxItem({ taskId: task.id, runId: run.id, kind: "merge_conflict", title: "t", detail: "d", payload: { retry: true } });
    repo.resolveInboxItem(item.id, "approved");
    expect(verdicts()).toEqual({ [task.id]: false });
  });

  it("counts only a git conflict as no fix run", () => {
    const { repo, add, verdicts } = judged();
    const merged = (payload: Record<string, unknown>) => {
      const { task, run } = add({ checks: [{ ok: true }], audit: null });
      repo.createTaskRun({ taskId: task.id, provider: "codex-cli", pid: null, logPath: "log" });
      repo.resolveInboxItem(repo.createInboxItem({ taskId: task.id, runId: run.id, kind: "merge_conflict", title: "t", detail: "d", payload }).id, "approved");
      return task.id;
    };
    const conflicted = merged({ conflict: true });
    const failedCheck = merged({});
    expect(verdicts()).toEqual({ [conflicted]: true, [failedCheck]: false });
  });

  it("takes an audit without a usable verdict as none", () => {
    const { add, verdicts } = judged();
    const unusable = { reviewerMembershipId: "m2", summary: "chatter", findings: [{ severity: "high", summary: NO_VERDICT_FINDING }] };
    const checked = add({ checks: [{ ok: true }], audit: unusable });
    add({ checks: [], audit: unusable });
    expect(verdicts()).toEqual({ [checked.task.id]: true });
  });

  it("reads each run's events and evidence through the task index", () => {
    const { db, store } = openStore();
    const prepare = vi.spyOn(db, "prepare");
    store.listRunFacts("2000-01-01T00:00:00.000Z");
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${prepare.mock.calls[0]![0]}`).all("2000") as { detail: string }[];
    const lookups = plan.map((row) => row.detail).filter((detail) => /^(SCAN|SEARCH) [ae]\b/.test(detail));
    expect(lookups).toHaveLength(3);
    for (const detail of lookups) expect(detail).toMatch(/^SEARCH .*task_id=\?/);
  });

  it("leaves out a run whose verification was skipped", () => {
    const { add, verdicts } = judged();
    add({ checks: [], audit: { reviewerMembershipId: "m2", summary: "fine", findings: [] } }, true);
    expect(verdicts()).toEqual({});
  });

  it("leaves out a run nothing judged", () => {
    const { add, verdicts } = judged();
    add({ checks: [], audit: null });
    add({ checks: [], audit: noVerdict("No eligible reviewer membership is available", null) });
    add({ checks: [], audit: noVerdict("Audit unavailable (ETIMEDOUT)", "m2") });
    const audited = add({ checks: [], audit: { reviewerMembershipId: "m2", summary: "fine", findings: [] } });
    const checked = add({ checks: [{ ok: true }], audit: noVerdict("Audit unavailable (ETIMEDOUT)", "m2") });
    expect(verdicts()).toEqual({ [audited.task.id]: true, [checked.task.id]: true });
  });
});

describe("providers file", () => {
  const file = {
    version: 1,
    memberships: [{ id: "m1", adapter: "codex-cli", label: "m1", binary: "codex", priority: 1 }],
    errorRules: {}
  };

  it("loads a providers file without a quota section", () => {
    expect(ProvidersFileSchema.parse(file).quota).toEqual({ criticalRatio: 0.85, minHeadroomGain: 0.2 });
  });

  it("loads a membership without codexHome", () => {
    expect(ProvidersFileSchema.parse(file).memberships[0]!.codexHome).toBeUndefined();
    const own = { ...file, memberships: [{ ...file.memberships[0], codexHome: "/home/me/.codex-two" }] };
    expect(ProvidersFileSchema.parse(own).memberships[0]!.codexHome).toBe("/home/me/.codex-two");
  });
});
