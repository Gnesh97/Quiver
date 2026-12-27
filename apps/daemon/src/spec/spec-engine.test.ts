import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterContract, AdapterRunInput, ProviderMembershipConfig, Workspace, WsServerMessage } from "@acp/shared";
import { getAdapter } from "@acp/adapters";
import { isProcessAlive, WorktreeManager, type ProvidersConfigLoader } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { DagScheduler } from "../orchestrator/dag-scheduler.js";
import { RunOrchestrator } from "../orchestrator/run-orchestrator.js";
import { SpecEngine } from "./spec-engine.js";

const SECRET = "sk-1234567890abcdef123456";
const draft = { summary: "export", design: `use ${SECRET}`, acceptanceCriteria: ["works"], affectedModules: ["app"] };
const task = (key: string, dependsOn: string[] = []) => ({ key, title: key, prompt: `do ${key}`, files: [`src/${key}.ts`], dependsOn });
const review = {
  edgeCases: [], costRisks: [], finalSpec: "final",
  assumptions: [{ id: "a1", kind: "objection", statement: "format?", severity: "high" }],
  tasks: [task("one"), task("two", ["one"])]
};
const fenced = (value: unknown) => `Here:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let workspace: Workspace;
let pool: ProviderPool;
let calls: AdapterRunInput[];
let broadcasts: WsServerMessage[];
let replies: string[];
let exitCode: number;
let runningEngine: SpecEngine | null;

const member = (id: string, priority: number): ProviderMembershipConfig => ({
  id, adapter: "fake", label: id, binary: process.execPath, priority, concurrencyLimit: 1, windowLimit: 100, windowDurationSec: 60, enabled: true
});

const fake = {
  id: "fake", binary: "fake-cli",
  buildCommand: (input: AdapterRunInput) => {
    calls.push(input);
    const reply = replies[calls.length - 1] ?? "no reply";
    return { command: process.execPath, args: ["-e", `process.stdout.write(${JSON.stringify(reply)});process.exitCode=${exitCode}`], cwd: input.cwd };
  },
  parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
} as unknown as AdapterContract;

function engineWith(memberships: ProviderMembershipConfig[], adapter: AdapterContract = fake, timeoutMs?: number) {
  const loader = { getConfig: () => ({ memberships, quota: { criticalRatio: 0.85, minHeadroomGain: 0.2 } }), getMembership: (id: string) => memberships.find((m) => m.id === id) };
  pool = new ProviderPool(repo, loader as unknown as ProvidersConfigLoader);
  runningEngine = new SpecEngine({ repo, providerPool: pool, dataDir: dir, timeoutMs, resolveAdapter: () => adapter, onBroadcast: (msg) => broadcasts.push(msg) });
  return runningEngine;
}

async function run(engine: SpecEngine) {
  const spec = engine.start(workspace, { request: "add export" });
  expect(spec.payload.status).toBe("running");
  await engine.whenSettled(spec.id);
  return { spec, payload: repo.getArtifact(spec.id)!.payload };
}

const slots = () => pool.listStates().map((s) => s.activeRuns);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-spec-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  workspace = repo.createWorkspace({ name: "w", rootPath: dir });
  calls = [];
  broadcasts = [];
  replies = [fenced(draft), fenced(review)];
  exitCode = 0;
  runningEngine = null;
});

afterEach(async () => {
  await runningEngine?.stop();
  db.close();
  // Windows can hold the folder for a moment after a killed CLI is gone, and rmSync does not retry "permission denied".
  await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 10_000, interval: 100 });
});

describe("SpecEngine", () => {
  it("observes a live warning and applies a pending choice only when the next pass starts", async () => {
    const claude = getAdapter("claude-code");
    const gates = [path.join(dir, "finish-draft"), path.join(dir, "finish-review")];
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }], { ...fake,
      parseLine: claude.parseLine.bind(claude), readQuota: claude.readQuota!.bind(claude),
      buildCommand: (input) => {
        const pass = calls.length;
        calls.push(input);
        const script = `console.log(JSON.stringify({type:"rate_limit_event",rate_limit_info:{status:"allowed_warning",rateLimitType:"five_hour"}}));`
          + `const check=setInterval(() => {if(require("node:fs").existsSync(${JSON.stringify(gates[pass])})) {`
          + `clearInterval(check);process.stdout.write(${JSON.stringify(replies[pass])});}},20);`;
        return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
      }
    });
    const selection = { mode: "pinned", primary: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" }, fallback: null } as const;
    const next = { ...selection, primary: { ...selection.primary, model: "claude-sonnet-5-6" } } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await vi.waitFor(() => expect(pool.getState("m1")?.quota).toMatchObject([{ window: "five_hour", status: "warning" }]));
    expect(slots()).toEqual([1]);
    const revision = (repo.getArtifact(spec.id)!.payload.selectionState as { revision: number }).revision;
    const changed = engine.updateSelection(spec.id, { selection: next, revision });
    expect(changed.payload.selectionState).toMatchObject({ selection, nextSelection: next, revision: revision + 1 });
    expect(() => engine.updateSelection(spec.id, { selection: { mode: "auto" }, revision })).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    fs.writeFileSync(gates[0]!, "");
    await vi.waitFor(() => expect(repo.getArtifact(spec.id)?.payload.selectionState).toMatchObject({ selection: next, nextSelection: null }));
    const pending = engine.updateSelection(spec.id, { selection: { mode: "auto" }, revision: revision + 2 });
    fs.writeFileSync(gates[1]!, "");
    await engine.whenSettled(spec.id);
    expect(calls.map(({ model }) => model)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-6"]);
    expect(repo.getArtifact(spec.id)?.payload).toMatchObject({ status: "awaiting_approval", selectionState: pending.payload.selectionState });
    const idle = engine.updateSelection(spec.id, { selection, revision: revision + 3 });
    expect(idle.payload.selectionState).toMatchObject({ selection, nextSelection: null, revision: revision + 4 });
    expect(broadcasts.at(-1)).toMatchObject({ kind: "artifact.updated", artifact: idle });
  });

  it.each([false, true])("reads a failed Codex pass's rollout only for the launch account (changed: %s)", async (changed) => {
    const codex = getAdapter("codex-cli");
    const home = path.join(dir, "codex-home");
    const threadId = "00000000-0000-7000-8000-000000000002";
    const now = new Date();
    const sessions = path.join(home, "sessions", `${now.getFullYear()}`, `${now.getMonth() + 1}`.padStart(2, "0"), `${now.getDate()}`.padStart(2, "0"));
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, `rollout-test-${threadId}.jsonl`), JSON.stringify({ timestamp: now.toISOString(),
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 1800 } } } }) + "\n");
    const account = { ...member("m1", 1), adapter: "codex-cli", codexHome: home };
    const gate = path.join(dir, "finish-codex-draft");
    const engine = engineWith([account], { ...fake, parseLine: codex.parseLine.bind(codex),
      buildCommand: (input) => {
        const script = `const check=setInterval(() => {if(require("node:fs").existsSync(${JSON.stringify(gate)})) {`
          + `clearInterval(check);console.log(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(threadId)}}));`
          + `process.stderr.write("rate limit reached");process.exitCode=1;}},20);`;
        return { command: process.execPath, args: ["-e", script], cwd: input.cwd };
      }
    });
    const spec = engine.start(workspace, { request: "add export" });
    if (changed) {
      account.codexHome = path.join(dir, "replacement-home");
      fs.mkdirSync(account.codexHome);
      pool.syncConfig();
    }
    fs.writeFileSync(gate, "");
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)?.payload).toMatchObject({ status: "failed", error: expect.stringContaining("rate limit reached") });
    const quota = pool.getState("m1")?.quota;
    if (changed) expect(quota).toEqual([]);
    else expect(quota).toMatchObject([{ window: "five_hour", status: "exhausted" }]);
    expect(slots()).toEqual([0]);
  });

  it("pins both passes and snapshots child choices", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli" }]);
    const worker = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      fallback: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" } } as const;
    const lead = { mode: "pinned", primary: worker.fallback, fallback: null } as const;
    const chat = repo.createChatSession({ workspaceId: workspace.id, leadSelection: lead, workerSelection: worker });
    const spec = engine.start(workspace, { request: "add export", chatSessionId: chat.id });
    expect(spec.payload.selectionState).toMatchObject({ selection: worker });
    repo.models.saveChat(chat.id, { ...chat.leadState!, revision: 1 }, { mode: "auto" }, 0);
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "awaiting_approval", architectMembershipId: "m2", skepticMembershipId: "m2" });
    expect(calls.map(({ model, effort, readOnly }) => [model, effort, readOnly])).toEqual([
      ["gpt-6.2-sol", "xhigh", true], ["gpt-6.2-sol", "xhigh", true]
    ]);
    expect(slots()).toEqual([0, 0]);
    const approved = engine.approve(spec.id, { resolutions: { a1: "CSV only" } });
    const worktreeManager = new WorktreeManager();
    const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir: dir });
    const dag = new DagScheduler({ repo, worktreeManager, orchestrator });
    const tasks = dag.materialize(approved);
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => repo.models.readTask(t.id).selection)).toEqual([worker, worker]);
  });

  it("checks the pinned spec slot before starting and keeps a busy account untouched", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli" }]);
    pool.acquireSlot("m2");
    const selection = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" }, fallback: null } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", draft: null });
    expect(calls).toHaveLength(0);
    expect(pool.getState("m2")).toMatchObject({ activeRuns: 1, windowCount: 1 });
    pool.releaseSlot("m2");
  });

  it("keeps the draft and stops before review when the first pass consumes the pinned account's last slot in the window", async () => {
    const engine = engineWith([{ ...member("m1", 1), adapter: "claude-code" }, { ...member("m2", 2), adapter: "codex-cli", windowLimit: 1 }]);
    const selection = { mode: "pinned", primary: { accountId: "m2", model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
      fallback: { accountId: "m1", model: "claude-haiku-5-5", reasoningEffort: "low" } } as const;
    const spec = engine.start(workspace, { request: "add export", selection });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", draft: { summary: "export" }, review: null });
    expect(calls).toHaveLength(1);
    expect(pool.getState("m1")?.windowCount).toBe(0);
    expect(pool.getState("m2")).toMatchObject({ activeRuns: 0, windowCount: 1 });
  });

  it("locks approval until every red flag is resolved", async () => {
    const engine = engineWith([member("m1", 1), member("m2", 2)]);
    const { spec, payload } = await run(engine);
    expect(payload.status).toBe("awaiting_approval");
    expect(() => engine.approve(spec.id, { resolutions: {} })).toThrow(/red flag/i);
    expect(() => engine.approve(spec.id, { resolutions: { a1: "  " } })).toThrow(/red flag/i);
    // An answer to nothing would be stored unmasked, as keys are not scrubbed.
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x", [SECRET]: "y" } })).toThrow(/unknown assumption/i);
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x", constructor: "y" } })).toThrow(/unknown assumption/i);
    expect(JSON.stringify(repo.getArtifact(spec.id))).not.toContain(SECRET);
    expect(engine.approve(spec.id, { resolutions: { a1: "CSV only" } }).payload.status).toBe("approved");
    expect(() => engine.approve(spec.id, { resolutions: { a1: "x" } })).toThrow(/awaiting approval/i);
    expect(() => engine.approve("art_missing", { resolutions: {} })).toThrow(/not found/i);
    expect(broadcasts.map((m) => m.kind)).toContain("artifact.updated");
  });

  it("uses two memberships read-only and masks secrets", async () => {
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ architectMembershipId: "m1", skepticMembershipId: "m2", sameMembershipFallback: false, error: null });
    expect((payload.plan as { nodes: unknown[] }).nodes).toHaveLength(2);
    expect(calls.map((c) => [c.readOnly, c.cwd])).toEqual([[true, dir], [true, dir]]);
    expect(calls[1]!.prompt).toContain("add export");
    expect(calls[1]!.prompt).toMatch(/never globs/i);
    expect(calls[1]!.prompt).toMatch(/Set `redFlag` to true/);
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(calls[1]!.prompt).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  it("keeps the number of the issue it was made from", async () => {
    const engine = engineWith([member("m1", 1), member("m2", 2)]);
    const spec = engine.start(workspace, { request: "add export", issue: { number: 12, includeOutsiders: false, hash: "a".repeat(40) } });
    await engine.whenSettled(spec.id);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "awaiting_approval", issueNumber: 12 });
  });

  it("falls back to the architect membership when it is the only one", async () => {
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "awaiting_approval", skepticMembershipId: "m1", sameMembershipFallback: true });
  });

  it.each([
    ["prose-only output", ["I would rather chat."], 0],
    ["a cyclic task list", [fenced(draft), fenced({ ...review, tasks: [task("one", ["two"]), task("two", ["one"])] })], 0],
    ["a failing CLI", [`boom ${SECRET}`], 1]
  ])("fails on %s and releases slots", async (_name, output, code) => {
    replies = output;
    exitCode = code;
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ status: "failed", plan: null });
    expect(payload.error).toBeTruthy();
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(slots()).toEqual([0, 0]);
  });

  // A CLI that starts its own child, like the real shims do, and never answers.
  const hanging = (pidFile: string) => ({
    ...fake,
    buildCommand: (input: AdapterRunInput) => ({
      command: process.execPath,
      args: ["-e", `const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit",detached:process.platform==="win32"});require("fs").writeFileSync(${JSON.stringify(pidFile)},process.pid+" "+c.pid);setInterval(()=>{},1000)`],
      cwd: input.cwd
    })
  }) as AdapterContract;

  async function readPids(pidFile: string): Promise<number[]> {
    for (let i = 0; i < 800; i++) {
      const pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8").split(" ").map(Number) : [];
      if (pids.length === 2) return pids;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("CLI never started");
  }

  it("stop() kills the whole CLI tree, fails the run and frees the slot", async () => {
    const pidFile = path.join(dir, "pids");
    const engine = engineWith([member("m1", 1)], hanging(pidFile));
    const spec = engine.start(workspace, { request: "add export" });
    const pids = await readPids(pidFile);
    await engine.stop();
    expect(pids.map(isProcessAlive)).toEqual([false, false]);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", error: expect.stringMatching(/stopped/) });
    expect(slots()).toEqual([0]);
  }, 40_000);

  it("kills the whole CLI tree on timeout", async () => {
    const pidFile = path.join(dir, "pids");
    // Fired by hand: a real timeout can end a CLI on a busy machine before it has started its child.
    const timers = vi.spyOn(globalThis, "setTimeout");
    const engine = engineWith([member("m1", 1)], hanging(pidFile), 123_456);
    const spec = engine.start(workspace, { request: "add export" });
    const fire = timers.mock.calls.find(([, ms]) => ms === 123_456)![0] as () => void;
    timers.mockRestore();
    const pids = await readPids(pidFile);
    fire();
    await engine.whenSettled(spec.id);
    expect(pids.map(isProcessAlive)).toEqual([false, false]);
    expect(repo.getArtifact(spec.id)!.payload).toMatchObject({ status: "failed", error: expect.stringMatching(/timeout/) });
  }, 40_000);

  const running = (command: string, script = "") => ({
    ...fake, buildCommand: (input: AdapterRunInput) => ({ command, args: ["-e", script], cwd: input.cwd })
  }) as AdapterContract;

  it.each([
    ["prints too much", running(process.execPath, `process.stdout.write("x".repeat(17 * 1024 * 1024)); setInterval(() => {}, 1000)`), /output too large/],
    ["cannot be started", running("definitely-not-installed-xyz"), /ENOENT/],
    ["explains its failure on stdout", running(process.execPath, `console.log("quota used up"); process.exitCode = 1`), /quota used up/]
  ])("fails and frees the slot when the CLI %s", async (_name, adapter, error) => {
    const { payload } = await run(engineWith([member("m1", 1)], adapter));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(slots()).toEqual([0]);
  }, 40_000);

  it("fails instead of letting the skeptic review half a draft", async () => {
    replies = [fenced({ ...draft, design: "d".repeat(25_000) }), fenced(review)];
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/too long/) });
    expect(calls).toHaveLength(1);
    expect(slots()).toEqual([0, 0]);
  });

  it("masks a stderr secret that straddles the truncation point", async () => {
    const noisy = {
      ...fake,
      buildCommand: (input: AdapterRunInput) => ({
        command: process.execPath,
        args: ["-e", `process.stderr.write(${JSON.stringify(`${SECRET} ${"x".repeat(489)}`)});process.exitCode=1`],
        cwd: input.cwd
      })
    } as AdapterContract;
    const { payload } = await run(engineWith([member("m1", 1)], noisy));
    expect(payload.status).toBe("failed");
    expect(payload.error).not.toContain(SECRET.slice(-9));
  });

  it("applies the project's deny paths to both passes and removes the settings files", async () => {
    fs.writeFileSync(path.join(dir, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [private.txt]\n");
    fs.writeFileSync(path.join(dir, "private.txt"), "x");
    const seen: { file: string; body: string }[] = [];
    const claude = {
      ...fake, id: "claude-code",
      buildCommand: (input: AdapterRunInput) => {
        seen.push({ file: input.settingsFile!, body: fs.readFileSync(input.settingsFile!, "utf8") });
        return fake.buildCommand(input);
      }
    } as AdapterContract;
    const { payload } = await run(engineWith([member("m1", 1), member("m2", 2)], claude));
    expect(payload.status).toBe("awaiting_approval");
    expect(seen).toHaveLength(2);
    for (const { file, body } of seen) {
      expect(body).toMatch(/Read\([^)]*private\.txt\)/);
      expect(body).toMatch(/Read\([^)]*acp\.sqlite\)/);
      expect(fs.existsSync(file)).toBe(false);
    }
  });

  it("rejects duplicate assumption ids", async () => {
    replies = [fenced(draft), fenced({ ...review, assumptions: [review.assumptions[0], review.assumptions[0]] })];
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/duplicate assumption/i) });
  });

  it("rejects assumption ids that only become equal once they are masked", async () => {
    const [flag] = review.assumptions;
    replies = [fenced(draft), fenced({ ...review, assumptions: [{ ...flag, id: SECRET }, { ...flag, id: `${SECRET}x` }] })];
    const { payload } = await run(engineWith([member("m1", 1)]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/duplicate assumption/i) });
  });

  it("fails when no membership is eligible", async () => {
    const { payload } = await run(engineWith([]));
    expect(payload).toMatchObject({ status: "failed", error: expect.stringMatching(/membership/i) });
  });
});
