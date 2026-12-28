import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { isProcessAlive } from "@acp/core";
import { ClaudeCodeAdapter, CodexCliAdapter } from "@acp/adapters";
import type {
  AdapterCommand, AdapterContract, AdapterRunInput, Artifact, ChatMessage, ChatSession,
  InboxItem, ModelSelection, QuotaNoticeView, ResolveInboxInput, SpecPayload, Task, TaskRun, WsServerMessage
} from "@acp/shared";
import { startDaemon } from "./index.js";

/**
 * Phase 3B definition of done, on the daemon exactly as `startDaemon` wires it and over its real HTTP port.
 * Only the adapters are fake: every "CLI" is a node script, so no LLM is ever called.
 */
const fake = vi.hoisted(() => ({ resolveAdapter: undefined as ((id: string) => AdapterContract) | undefined }));
vi.mock("@acp/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@acp/adapters")>()),
  getAdapter: (id: string) => fake.resolveAdapter!(id)
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  fake.resolveAdapter = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const NAMES = ["alpha", "beta"] as const;
const draft = { summary: "two files", design: "one file each", acceptanceCriteria: ["both files exist"], affectedModules: ["feature"] };
const review = {
  edgeCases: [], costRisks: [], finalSpec: "Add one file per feature.",
  assumptions: [{ id: "a1", kind: "objection", statement: "which format?", severity: "high", redFlag: true, rationale: "unstated" }],
  tasks: NAMES.map((name) => ({ key: name, title: name, prompt: `BUILD-${name}`, files: [`feature/${name}.txt`], dependsOn: [] }))
};

async function startStack() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-e2e-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  const releaseFile = path.join(dir, "release");
  const verifyLog = path.join(dir, "verify.log");
  const pidFile = (name: string) => path.join(dir, `pid-${name}`);
  fs.mkdirSync(path.join(root, "feature"), { recursive: true });

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  for (const [key, value] of [["user.email", "t@example.com"], ["user.name", "T"], ["core.autocrlf", "false"]]) git("config", key!, value!);
  // Fails on any malformed feature file and records which files each tested tree held.
  fs.writeFileSync(path.join(root, "verify.cjs"), `const fs = require("fs");
const files = fs.readdirSync("feature").filter((f) => f.endsWith(".txt")).sort();
for (const f of files) if (fs.readFileSync("feature/" + f, "utf8") !== "ok " + f) process.exit(1);
fs.appendFileSync(${JSON.stringify(verifyLog)}, files.join(",") + "\\n");
`);
  fs.writeFileSync(path.join(root, "feature", ".keep"), "");
  fs.writeFileSync(path.join(root, ".acp.yaml"),
    JSON.stringify({ version: 1, verify: { test: [{ command: process.execPath, args: ["verify.cjs"] }] } }));
  git("add", ".");
  git("commit", "-m", "init");

  const node = (script: string, cwd: string) => ({ command: process.execPath, args: ["-e", script], cwd });
  const print = (value: unknown, cwd: string) => node(`process.stdout.write(${JSON.stringify(JSON.stringify(value))})`, cwd);
  // Writes its file, then stays alive until released. Alpha commits itself; beta leaves that to the merge queue.
  const worker = (name: string, cwd: string) => node(`const fs = require("fs");
    fs.writeFileSync("feature/${name}.txt", "ok ${name}.txt");
    if (${name === "alpha"}) for (const args of [["add", "feature"], ["commit", "-m", "alpha by worker"]]) require("child_process").execFileSync("git", args);
    fs.writeFileSync(${JSON.stringify(`${pidFile(name)}.tmp`)}, String(process.pid));
    fs.renameSync(${JSON.stringify(`${pidFile(name)}.tmp`)}, ${JSON.stringify(pidFile(name))});
    setTimeout(() => process.exit(1), 120_000);
    setInterval(() => fs.existsSync(${JSON.stringify(releaseFile)}) && process.exit(0), 20);`, cwd);
  const adapter = {
    healthCheck: async () => ({ ok: true, version: null, error: null }),
    id: "codex-cli", binary: "fake-cli",
    capabilities: { supportsJsonStream: false, supportsMidFlightSteering: false, supportsSessionResume: false,
      supportsMcpInjection: false, supportsEffortFlag: false, supportsApprovalHook: false },
    buildCommand: ({ cwd, prompt }: AdapterRunInput) => {
      // Order matters: the audit prompt quotes the task prompt.
      if (prompt.startsWith("You are the architect")) return print(draft, cwd);
      if (prompt.startsWith("You are the skeptic")) return print(review, cwd);
      if (prompt.startsWith("Review this worktree diff")) return print({ summary: "clean", findings: [] }, cwd);
      const name = NAMES.find((n) => prompt.includes(`BUILD-${n}`));
      return name ? worker(name, cwd) : node("process.exit(1)", cwd);
    },
    classifyError: (text: string) => ({ errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary: text }),
    parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
  } as unknown as AdapterContract;
  fake.resolveAdapter = () => adapter;

  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const signals = ["SIGINT", "SIGTERM"] as const;
  const before = signals.map((signal) => process.listeners(signal));
  const daemon = await startDaemon({ dataDir, port: 0 });
  cleanups.push(async () => {
    // The production shutdown, called directly so the test runner's own handlers stay out of it.
    (process.listeners("SIGTERM").at(-1) as () => void)();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 40_000 });
    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
      }
    });
  });

  const api = async <T>(method: "GET" | "POST", url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${url}`, {
      method,
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const waitFor = <T>(check: () => Promise<T>) => vi.waitFor(check, { timeout: 60_000, interval: 50 });

  return { api, waitFor, git, root, releaseFile, verifyLog, pidFile };
}

describe("Phase 3B definition of done", () => {
  it("runs a spec's two tasks in parallel and lands both on a passing main", async () => {
    const { api, waitFor, git, root, releaseFile, verifyLog, pidFile } = await startStack();

    const workspace = await api<{ id: string }>("POST", "/api/workspaces", { name: "e2e", rootPath: root, allowBootstrapCommands: true });
    expect(workspace.status).toBe(201);

    const created = await api<{ spec: Artifact }>("POST", `/api/workspaces/${workspace.body.id}/specs`, { request: "add two features" });
    expect(created.status).toBe(202);
    const specId = created.body.spec.id;
    await waitFor(async () => {
      const { body } = await api<{ specs: Artifact[] }>("GET", `/api/workspaces/${workspace.body.id}/specs`);
      expect((body.specs[0]!.payload as SpecPayload)).toMatchObject({ status: "awaiting_approval", error: null });
    });

    expect((await api("POST", `/api/specs/${specId}/approve`, { resolutions: {} })).status).toBe(409);
    const approved = await api<{ spec: Artifact }>("POST", `/api/specs/${specId}/approve`, { resolutions: { a1: "plain text" } });
    expect(approved.status).toBe(200);
    const { taskIds } = approved.body.spec.payload as SpecPayload;
    const ids = NAMES.map((name) => taskIds[name]!);
    const tasks = async () => {
      const { body } = await api<{ tasks: Task[] }>("GET", "/api/tasks");
      return ids.map((id) => body.tasks.find((t) => t.id === id)!);
    };

    // DoD 1: both agents are alive at the same moment, each in its own worktree.
    const running = await waitFor(async () => {
      for (const name of NAMES) expect(fs.existsSync(pidFile(name))).toBe(true);
      const both = await tasks();
      expect(both.map((t) => t.status)).toEqual(["running", "running"]);
      return both;
    });
    for (const name of NAMES) expect(isProcessAlive(Number(fs.readFileSync(pidFile(name), "utf8")))).toBe(true);
    const [alpha, beta] = running.map((t) => t.worktreePath!);
    expect(path.resolve(alpha!)).not.toBe(path.resolve(beta!));
    for (const worktree of [alpha!, beta!]) expect(path.resolve(worktree)).not.toBe(path.resolve(root));
    expect(fs.readdirSync(path.join(alpha!, "feature")).sort()).toEqual([".keep", "alpha.txt"]);
    expect(fs.readdirSync(path.join(beta!, "feature")).sort()).toEqual([".keep", "beta.txt"]);
    const alphaCommit = git("rev-parse", running[0]!.branchName!);
    const before = git("rev-parse", "main");
    expect(alphaCommit).not.toBe(before);

    fs.writeFileSync(releaseFile, "");
    await waitFor(async () => expect((await tasks()).map((t) => t.status)).toEqual(["ready_to_merge", "ready_to_merge"]));
    expect(git("rev-parse", "main")).toBe(before);

    // DoD 2: both merge, one after the other, and main still passes.
    fs.rmSync(verifyLog);
    for (const id of ids) expect((await api("POST", `/api/tasks/${id}/enqueue-merge`)).status).toBe(202);
    await waitFor(async () => expect((await tasks()).map((t) => t.status)).toEqual(["done", "done"]));

    // The second merge was verified on a tree that already held the first one's file.
    expect(fs.readFileSync(verifyLog, "utf8").trim().split("\n")).toEqual(["alpha.txt", "alpha.txt,beta.txt"]);
    const log = git("log", "main", "--format=%H %B");
    expect(log).toContain(alphaCommit);
    expect(log).toContain(`Task: ${ids[1]}`);
    expect(git("ls-tree", "--name-only", "main", "feature/").split("\n"))
      .toEqual(["feature/.keep", "feature/alpha.txt", "feature/beta.txt"]);
    // The user's checkout followed main, and main's tree passes the verify command.
    expect(git("status", "--porcelain")).toBe("");
    expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
    execFileSync(process.execPath, ["verify.cjs"], { cwd: root });
  });
});

const LEAD_PICK = {
  mode: "pinned", primary: { accountId: "lead", model: "gpt-6.2-sol", reasoningEffort: "medium" }, fallback: null
} as const satisfies ModelSelection;
const WORKER_PICK = {
  mode: "pinned",
  primary: { accountId: "primary", model: "claude-haiku-5-5", reasoningEffort: "high" },
  fallback: { accountId: "backup", model: "gpt-6-luna", reasoningEffort: "xhigh" }
} as const satisfies ModelSelection;
const RESUME_PICK = {
  mode: "pinned", primary: { accountId: "resume", model: "claude-opus-5-6", reasoningEffort: "max" }, fallback: null
} as const satisfies ModelSelection;

type Launch = {
  stage: "lead" | "primary" | "backup" | "resume";
  pid: number;
  modelArgs: string[];
  resumedSession: boolean;
  codexHome: string | null;
};
type TaskDetail = { task: Task; runs: TaskRun[]; diff: string };
type ChatDetail = { session: ChatSession; messages: ChatMessage[]; tasks: Task[] };
type QuotaApi = <T>(method: "GET" | "POST", url: string, body?: unknown) => Promise<{ status: number; body: T }>;
const waitForPhase = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 20_000, interval: 50 });

function quotaFixture(scenario: "pinned" | "auto") {
  vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iş kota e2e-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  const configDir = path.join(dir, "config");
  const controlDir = path.join(dir, "control");
  const primaryHome = path.join(dir, "primary-home");
  const resumeHome = path.join(dir, "resume-home");
  const leadHome = path.join(dir, "lead-home");
  const backupHome = path.join(dir, "backup-home");
  for (const folder of [root, configDir, controlDir, primaryHome, resumeHome, leadHome, backupHome]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(root, "README.md"), "Fixture repository\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("add", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "init");

  vi.stubEnv("ACP_CONFIG_DIR", configDir);
  fs.writeFileSync(path.join(configDir, "providers.yaml"), JSON.stringify({
    version: 1,
    errorRules: { rate_limit: ["rate limit"], auth: ["unauthorized"], transient: ["overloaded"] },
    memberships: [
      { id: "primary", label: "Primary", adapter: "claude-code", binary: "claude", priority: 1, claudeConfigDir: primaryHome },
      { id: "backup", label: "Backup", adapter: "codex-cli", binary: "codex", priority: 2, codexHome: backupHome },
      { id: "resume", label: "Resume", adapter: "claude-code", binary: "claude", priority: 3, claudeConfigDir: resumeHome },
      { id: "lead", label: "Lead", adapter: "codex-cli", binary: "codex", priority: 4, codexHome: leadHome }
    ]
  }));
  const script = fileURLToPath(new URL("./phase3b-quota-cli.fixture.cjs", import.meta.url));
  const adapters = [new ClaudeCodeAdapter(), new CodexCliAdapter()].map((adapter) => {
    const build = adapter.buildCommand.bind(adapter);
    const resume = adapter.buildResumeCommand.bind(adapter);
    const fakeCli = (command: AdapterCommand): AdapterCommand => ({
      ...command, command: process.execPath, args: [script, controlDir, scenario, adapter.id, ...command.args]
    });
    return Object.assign(adapter, {
      healthCheck: async () => ({ ok: true, version: "test", error: null }),
      buildCommand: (input: AdapterRunInput) => fakeCli(build(input)),
      buildResumeCommand: (input: Parameters<AdapterContract["buildResumeCommand"]>[0]) => fakeCli(resume(input))
    });
  });
  fake.resolveAdapter = (id) => adapters.find((adapter) => adapter.id === id)!;

  const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  const boot = async () => {
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const daemon = await startDaemon({ dataDir, port: 0 });
    const base = `127.0.0.1:${daemon.port}`;
    const api = async <T>(method: "GET" | "POST", url: string, body?: unknown) => {
      const response = await fetch(`http://${base}${url}`, {
        method,
        headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000)
      });
      return { status: response.status, body: await response.json() as T };
    };
    const stop = async () => {
      if (!daemon.db.open) return;
      const calls = exit.mock.calls.length;
      try {
        expect((await api("POST", "/api/shutdown")).status).toBe(200);
        await waitForPhase(() => expect(exit).toHaveBeenCalledTimes(calls + 1));
      } finally {
        signals.forEach((signal, i) => {
          for (const listener of process.listeners(signal)) {
            if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
          }
        });
      }
    };
    cleanups.push(stop);
    const subscribe = async () => {
      const socket = new WebSocket(`ws://${base}/ws?token=${daemon.token}`, { handshakeTimeout: 20_000 });
      cleanups.push(() => socket.terminate());
      const messages: WsServerMessage[] = [];
      socket.on("message", (message) => messages.push(JSON.parse(message.toString()) as WsServerMessage));
      await once(socket, "open");
      return { messages, disconnect: () => socket.terminate() };
    };
    return { api, stop, subscribe };
  };
  const launches = (): Launch[] => fs.readdirSync(controlDir)
    .filter((file) => file.startsWith("launch-") && file.endsWith(".json"))
    .map((file) => JSON.parse(fs.readFileSync(path.join(controlDir, file), "utf8")) as Launch);
  const release = (stage: Launch["stage"]) => {
    // Separate attempts in the persisted timeline without depending on wall clock delays.
    vi.setSystemTime(new Date(Date.now() + 1000));
    fs.writeFileSync(path.join(controlDir, `release-${stage}`), "");
  };
  return { root, boot, launches, release };
}

async function dispatchFromLead(
  { api }: { api: QuotaApi },
  root: string,
  workerSelection: ModelSelection
) {
  const workspace = await api<{ id: string }>("POST", "/api/workspaces", { name: "Quota fixture", rootPath: root });
  expect(workspace.status).toBe(201);
  const chat = await api<{ session: ChatSession }>("POST", `/api/workspaces/${workspace.body.id}/chats`, {
    leadSelection: LEAD_PICK, workerSelection, autoWake: false
  });
  expect(chat.status, JSON.stringify(chat.body)).toBe(201);
  const url = `/api/chats/${chat.body.session.id}`;
  const turn = await api<{ message: ChatMessage }>("POST", `${url}/messages`, { content: "Ask a Worker to add a greeting." });
  expect(turn.status, JSON.stringify(turn.body)).toBe(200);
  const { body } = await api<ChatDetail>("GET", url);
  expect(body.session).toMatchObject({ status: "idle", membershipId: "lead", model: "gpt-6.2-sol", effort: "medium" });
  expect(body.tasks).toHaveLength(1);
  expect(turn.body.message.linkedTaskIds).toEqual([body.tasks[0]!.id]);
  return body.tasks[0]!;
}

describe("Model selection and quota recovery over HTTP, MCP and WebSocket", () => {
  it("dispatches with the worker choice and resumes once after a quota pause", { timeout: 90_000 }, async () => {
    const { root, boot, launches, release } = quotaFixture("pinned");
    const first = await boot();
    const { messages, disconnect } = await first.subscribe();
    const task = await dispatchFromLead(first, root, WORKER_PICK);
    expect(task.selectionState?.selection).toEqual(WORKER_PICK);
    const taskUrl = `/api/tasks/${task.id}`;
    const pendingUrl = "/api/inbox?status=pending";

    const warning = await waitForPhase(() => {
      const message = messages.find((message) => message.kind === "quota.notice.updated" && message.status === "warning");
      expect(message).toMatchObject({
        kind: "quota.notice.updated", accountId: "primary", window: "five_hour", endsAt: "2040-01-01T02:00:00.000Z"
      });
      return message as Extract<WsServerMessage, { kind: "quota.notice.updated" }>;
    });
    expect(launches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "lead", modelArgs: ["-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="medium"'], codexHome: "lead-home" }),
      expect.objectContaining({ stage: "primary", modelArgs: ["--model", "claude-haiku-5-5", "--effort", "high"] })
    ]));
    const running = (await first.api<TaskDetail>("GET", taskUrl)).body;
    const primaryPid = launches().find((launch) => launch.stage === "primary")!.pid;
    expect(running.runs).toMatchObject([{ status: "running", membershipId: "primary", pid: primaryPid }]);
    const dismissed = await first.api<{ notice: QuotaNoticeView }>("POST", `/api/quota-notices/${warning.id}/dismiss`);
    expect(dismissed.status).toBe(200);
    expect(dismissed.body.notice).toMatchObject({ id: warning.id, status: "dismissed", revision: warning.revision + 1 });
    await waitForPhase(() => expect(messages).toContainEqual({ kind: "quota.notice.updated", ...dismissed.body.notice }));
    expect((await first.api<TaskDetail>("GET", taskUrl)).body.runs).toEqual(running.runs);
    expect(isProcessAlive(primaryPid)).toBe(true);

    release("primary");
    await waitForPhase(() => {
      expect(launches()).toHaveLength(3);
      expect(launches().find((launch) => launch.stage === "backup")).toMatchObject({
        codexHome: "backup-home", modelArgs: ["-m", "gpt-6-luna", "-c", 'model_reasoning_effort="xhigh"'], resumedSession: false
      });
    });
    release("backup");
    const paused = await waitForPhase(async () => {
      const { body } = await first.api<TaskDetail>("GET", taskUrl);
      expect(body.task.status).toBe("needs_approval");
      return body;
    });
    expect(paused.runs).toMatchObject([
      { membershipId: "primary", status: "failed", errorClass: "rate_limit" },
      { membershipId: "backup", status: "failed", errorClass: "rate_limit", handoffFromRunId: running.runs[0]!.id }
    ]);
    expect(paused.diff).toContain("+hello from primary");
    expect(launches()).toHaveLength(3);
    const { body: pending } = await first.api<{ items: InboxItem[] }>("GET", pendingUrl);
    expect(pending.items).toMatchObject([{ kind: "quota_reached", taskId: task.id, runId: paused.runs[1]!.id }]);

    disconnect();
    await first.stop();
    const restarted = await boot();
    expect((await restarted.api<{ items: InboxItem[] }>("GET", pendingUrl)).body).toEqual(pending);
    const resolveUrl = `/api/inbox/${pending.items[0]!.id}/resolve`;
    const choice = { decision: "approved", selection: RESUME_PICK } satisfies ResolveInboxInput;
    const resolutions = await Promise.all([
      restarted.api("POST", resolveUrl, choice),
      restarted.api("POST", resolveUrl, choice)
    ]);
    expect(resolutions.map(({ status }) => status).sort((a, b) => a - b), JSON.stringify(resolutions)).toEqual([200, 409]);
    const resumed = await waitForPhase(() => {
      expect(launches()).toHaveLength(4);
      return launches().find((launch) => launch.stage === "resume");
    });
    expect(resumed).toMatchObject({
      modelArgs: ["--model", "claude-opus-5-6", "--effort", "max"], resumedSession: false
    });
    const continuing = (await restarted.api<TaskDetail>("GET", taskUrl)).body;
    expect(continuing.runs).toMatchObject([
      { id: paused.runs[0]!.id, status: "failed" },
      { id: paused.runs[1]!.id, status: "failed" },
      { membershipId: "resume", pid: resumed!.pid, status: "running", handoffFromRunId: paused.runs[1]!.id }
    ]);
    release("resume");
    const completed = await waitForPhase(async () => {
      const { body } = await restarted.api<TaskDetail>("GET", taskUrl);
      expect(body.task.status).toBe("ready_to_merge");
      return body;
    });
    expect(completed.diff).toContain("+hello from primary\n+hello from resume");
    expect(completed.runs.map((run) => run.status)).toEqual(["failed", "failed", "completed"]);
    expect((await restarted.api<{ items: InboxItem[] }>("GET", pendingUrl)).body.items).toEqual([]);
    expect((await restarted.api<{ tasks: Task[] }>("GET", "/api/tasks")).body.tasks.map((task) => task.id)).toEqual([task.id]);
    expect(launches()).toHaveLength(4);
  });

  it("keeps the existing account order and failover for an Auto worker", { timeout: 90_000 }, async () => {
    const { root, boot, launches, release } = quotaFixture("auto");
    const daemon = await boot();
    const { messages } = await daemon.subscribe();
    const task = await dispatchFromLead(daemon, root, { mode: "auto" });
    expect(task.selectionState?.selection).toEqual({ mode: "auto" });
    await waitForPhase(() => expect(launches().find((launch) => launch.stage === "primary")).toBeDefined());
    release("primary");
    await waitForPhase(() => expect(launches().find((launch) => launch.stage === "backup")).toBeDefined());
    release("backup");
    const completed = await waitForPhase(async () => {
      const { body } = await daemon.api<TaskDetail>("GET", `/api/tasks/${task.id}`);
      expect(body.task.status).toBe("ready_to_merge");
      return body;
    });
    expect(completed.runs).toMatchObject([
      { membershipId: "primary", status: "failed", errorClass: "rate_limit" },
      { membershipId: "backup", status: "completed" }
    ]);
    expect(completed.diff).toContain("+hello from primary\n+hello from backup");
    expect(messages).not.toContainEqual(expect.objectContaining({
      kind: "inbox.updated", item: expect.objectContaining({ kind: "quota_reached" })
    }));
    expect((await daemon.api<{ items: InboxItem[] }>("GET", "/api/inbox?status=pending")).body.items).toEqual([]);
    expect(launches()).toHaveLength(3);
  });
});
