import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelSelection, Task, WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { CheckProposalService } from "./check-proposals.js";
import { handleMcpHttpRequest, type McpServerDeps } from "./mcp-server.js";

import { buildAutoWakePrompt } from "../chat/lead-chat-handoff.js";
const TASK_READ_TOOLS = ["read_task_activity", "read_task_output"];
const SECRET = "sk-1234567890abcdef123456";
const MEMORY_TOOLS = ["memory_add", "memory_search", "memory_supersede"];
const INSPECT_TOOLS = ["repo_git_diff", "repo_git_log", "repo_git_status", "repo_list_files", "repo_read_file", "repo_search"];
const workerSelection = {
  mode: "pinned",
  primary: { accountId: "worker", model: "gpt-6.2-sol", reasoningEffort: "medium" },
  fallback: { accountId: "backup", model: "gpt-6-luna", reasoningEffort: "low" }
} satisfies ModelSelection;

function pinWorkerChoice() {
  chatA = repo.createChatSession({
    workspaceId: wsA,
    leadSelection: { mode: "pinned", primary: { accountId: "lead", model: "claude-sonnet-5-6", reasoningEffort: "high" }, fallback: null },
    workerSelection
  }).id;
}

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let broadcasts: WsServerMessage[];
let orchestrator: {
  previewDryRun: ReturnType<typeof vi.fn>;
  startOrQueue: ReturnType<typeof vi.fn>;
  steerTask: ReturnType<typeof vi.fn>;
};
let deps: McpServerDeps;
let wsA: string;
let wsB: string;
let chatA: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-mcp-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  broadcasts = [];
  orchestrator = { previewDryRun: vi.fn(), startOrQueue: vi.fn(), steerTask: vi.fn() };
  deps = { repo, dataDir: dir, orchestrator, onBroadcast: (msg) => broadcasts.push(msg) };
  wsA = repo.createWorkspace({ name: "a", rootPath: path.join(dir, "a") }).id;
  wsB = repo.createWorkspace({ name: "b", rootPath: path.join(dir, "b") }).id;
  chatA = repo.createChatSession({ workspaceId: wsA }).id;
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Scope = "worker" | "lead";

function post(scope: Scope, query: Record<string, string>, method: string, params: unknown = {}) {
  const url = `http://127.0.0.1/mcp/${scope}?${new URLSearchParams(query)}`;
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  return handleMcpHttpRequest(scope, request, deps);
}

const queryFor = (scope: Scope, workspaceId: string): Record<string, string> => {
  if (scope === "worker") return { workspaceId };
  const runId = deps.attemptId?.(chatA);
  return { workspaceId, chatSessionId: chatA, ...(runId && { runId }) };
};

async function listTools(scope: Scope) {
  const response = await post(scope, queryFor(scope, wsA), "tools/list");
  const body = (await response.json()) as { result: { tools: { name: string; description?: string; annotations?: { readOnlyHint?: boolean } }[] } };
  return body.result.tools;
}

async function call(scope: Scope, name: string, args: Record<string, unknown>, workspaceId = wsA) {
  const response = await post(scope, queryFor(scope, workspaceId), "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = result.content[0]!.text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

const addNote = (title: string, workspaceId = wsA) =>
  call("worker", "memory_add", { kind: "note", title, content: `${title} body` }, workspaceId);

describe("MCP HTTP server", () => {
  it("completes initialize", async () => {
    const response = await post("worker", { workspaceId: wsA }, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" }
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { serverInfo: { name: "acp-worker-mcp-server" } } });
  });

  it("exposes only memory tools to workers", async () => {
    expect((await listTools("worker")).map((t) => t.name).sort()).toEqual(MEMORY_TOOLS);
  });

  it("registers only the memory tools listed in the tools query", async () => {
    const list = async (tools: string) => {
      const response = await post("worker", { workspaceId: wsA, tools }, "tools/list");
      const body = (await response.json()) as { result: { tools: { name: string }[] } };
      return body.result.tools.map((t) => t.name);
    };
    expect(await list("memory_search")).toEqual(["memory_search"]);
    expect((await list("memory_add,memory_search")).sort()).toEqual(["memory_add", "memory_search"]);
    // Empty is a limit too, not a missing one: the server then has no tools at all.
    const none = await post("worker", { workspaceId: wsA, tools: "" }, "tools/call", { name: "memory_search", arguments: { query: "x" } });
    expect(await none.json()).toMatchObject({ error: { code: -32601 } });
  });

  it("exposes memory and control plane tools to the lead", async () => {
    const tools = await listTools("lead");
    expect(tools.find((tool) => tool.name === "acp_dispatch_task")?.description)
      .toContain('Use profile "report" for questions, analysis and reports that need no code change.');
    expect(tools.map((t) => t.name).sort()).toEqual([
      "acp_dispatch_task",
      "acp_get_evidence",
      "acp_list_inbox",
      "acp_list_tasks",
      "acp_preview_task",
      "acp_steer_task",
      ...MEMORY_TOOLS,
      ...TASK_READ_TOOLS,
      ...INSPECT_TOOLS
    ]);
    expect(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort()).toEqual([
      "acp_get_evidence",
      "acp_list_inbox",
      "acp_list_tasks",
      "acp_preview_task",
      "memory_search",
      ...TASK_READ_TOOLS,
      ...INSPECT_TOOLS
    ]);
  });

  it("tells the lead why a task failed and what it ran on", async () => {
    const task = repo.createTask({ workspaceId: wsA, prompt: "Fix parser" });
    repo.setTaskFailure(task.id, { failureCode: "NO_CHANGES_PRODUCED", failureReason: "The worker finished without changing any files." });
    repo.setTaskRanWith(task.id, { provider: "codex-cli", accountId: "primary", accountLabel: "Codex Primary", model: "gpt-6.2-sol" });
    const result = JSON.stringify(await (await post("lead", queryFor("lead", wsA), "tools/call",
      { name: "acp_get_evidence", arguments: { taskId: task.id } })).json());
    for (const text of ["NO_CHANGES_PRODUCED", "without changing any files", "Codex Primary", "gpt-6.2-sol"]) expect(result).toContain(text);
    const prompt = buildAutoWakePrompt(repo.getTask(task.id)!, null);
    for (const text of ["NO_CHANGES_PRODUCED", "without changing any files", "Codex Primary"]) expect(prompt).toContain(text);
  });

  it("filters stored failure paths against the current Lead policy", async () => {
    const root = repo.getWorkspace(wsA)!.rootPath;
    fs.mkdirSync(root);
    const task = repo.createTask({ workspaceId: wsA, prompt: "Fix parser" });
    repo.setTaskFailure(task.id, {
      failureCode: "REPO_DIRTY", failureReason: "dirty", failureFiles: [".env", "hidden/file", "a.ts"], failureFileCount: 3
    });
    fs.writeFileSync(path.join(root, ".acp.yaml"), "version: 1\nenv:\n  denyPaths: [hidden]\n");
    const result = await call("lead", "acp_get_evidence", { taskId: task.id });
    expect(result.data.task.failureFiles).toEqual(["a.ts"]);
  });

  it("lists only the 50 most recently updated workspace tasks with scrubbed titles", async () => {
    const tasks = Array.from({ length: 51 }, (_, i) => repo.createTask({ workspaceId: wsA, prompt: `Task ${i} ${SECRET}` }));
    repo.createTask({ workspaceId: wsB, prompt: "foreign" });
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run("2099-01-01T00:00:00.000Z", tasks[0]!.id);
    const latest = repo.getTask(tasks[0]!.id)!;
    const result = await call("lead", "acp_list_tasks", {});
    expect(result.data.tasks).toHaveLength(50);
    expect(result.data.tasks[0]).toEqual({
      id: latest.id, title: "Task 0 [REDACTED_SECRET]", status: latest.status, updatedAt: latest.updatedAt
    });
    expect(result.text).not.toContain("foreign");
    expect(result.text).not.toContain(SECRET);
    deps.attemptId = () => "current";
    const stale = await post("lead", { workspaceId: wsA, chatSessionId: chatA, runId: "stale" }, "tools/call", {
      name: "acp_list_tasks", arguments: {}
    });
    expect(stale.status).toBe(401);
  });

  it("offers check proposals only to the current interactive Lead attempt", async () => {
    deps.checkProposals = new CheckProposalService({
      getWorkspace: (id) => repo.getWorkspace(id), isChatRunning: () => true, shareResult: vi.fn(),
      onBroadcast: deps.onBroadcast
    });
    deps.attemptId = () => "attempt";
    expect((await listTools("lead")).find(({ name }) => name === "acp_propose_check")?.annotations?.readOnlyHint).toBe(false);
    expect((await listTools("worker")).map(({ name }) => name)).not.toContain("acp_propose_check");
    const input = { command: ["git", "status"], reason: "Check local changes" };
    const stale = await post("lead", { workspaceId: wsA, chatSessionId: chatA, runId: "stale" }, "tools/call", {
      name: "acp_propose_check", arguments: input
    });
    expect(stale.status).toBe(401);
    const proposal = await call("lead", "acp_propose_check", input);
    expect(proposal.data).toMatchObject({ check: { ...input, status: "pending", chatSessionId: chatA, workspaceId: wsA } });
    expect(broadcasts).toContainEqual({ kind: "chat.check.updated", check: proposal.data.check });
    deps.isReportTurn = () => true;
    expect((await listTools("lead")).map(({ name }) => name)).not.toContain("acp_propose_check");
  });

  it("scrubs secrets, broadcasts, and isolates memory by workspace", async () => {
    const added = await call("worker", "memory_add", {
      kind: "rule",
      title: `deploy ${SECRET}`,
      content: `deploy with ${SECRET}`,
      tags: [SECRET]
    });
    expect(added.isError).toBe(false);
    expect(JSON.stringify(repo.getMemoryItem(added.data.item.id))).not.toContain(SECRET);
    expect(broadcasts).toEqual([{ kind: "memory.updated", item: added.data.item }]);
    expect((await call("worker", "memory_search", { query: "deploy" })).data.items).toHaveLength(1);
    expect((await call("worker", "memory_search", { query: "deploy" }, wsB)).data.items).toEqual([]);
  });

  it("rejects a sourceTaskId from another workspace", async () => {
    const foreign = repo.createTask({ workspaceId: wsB, prompt: "x" });
    const result = await call("worker", "memory_add", { kind: "note", title: "t", content: "c", sourceTaskId: foreign.id });
    expect(result.isError).toBe(true);
    expect(repo.listMemoryItems(wsA)).toEqual([]);
  });

  it("supersedes own items with scrubbed text and rejects foreign ones", async () => {
    const own = (await addNote("own")).data.item.id;
    const foreign = (await addNote("foreign", wsB)).data.item.id;
    broadcasts.length = 0;

    const rejected = await call("worker", "memory_supersede", { oldId: foreign, title: "t", content: "c" });
    expect(rejected.isError).toBe(true);
    expect(repo.getMemoryItem(foreign)?.status).toBe("active");
    expect(broadcasts).toEqual([]);

    const ok = await call("worker", "memory_supersede", { oldId: own, title: SECRET, content: SECRET });
    expect(ok.data.superseded.status).toBe("superseded");
    expect(JSON.stringify(ok.data.replacement)).not.toContain(SECRET);
    expect(broadcasts).toHaveLength(2);

    const again = await call("worker", "memory_supersede", { oldId: own, title: "t", content: "c" });
    expect(again.isError).toBe(true);
  });

  it("previews a task against the scoped workspace", async () => {
    orchestrator.previewDryRun.mockResolvedValue({ branchName: "acp/x" });
    const result = await call("lead", "acp_preview_task", { prompt: "fix it", profile: "deep_debug" });
    expect(result.data).toEqual({ branchName: "acp/x" });
    expect(orchestrator.previewDryRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: wsA }),
      expect.objectContaining({ prompt: "fix it", profile: "deep_debug" }),
      true
    );
  });

  it("dispatches with the chat session id without waiting for the run to finish", async () => {
    // The launch never settles, like a long worktree bootstrap.
    orchestrator.startOrQueue.mockImplementation((_workspace, _prompt, options) => {
      options?.onCreated?.({ id: "task_1", status: "queued" } as Task);
      return new Promise(() => {});
    });
    const result = await call("lead", "acp_dispatch_task", { prompt: "build it", skipVerification: true });
    expect(result.data).toEqual({ taskId: "task_1", status: "queued" });
    expect(orchestrator.startOrQueue).toHaveBeenCalledWith(
      expect.objectContaining({ id: wsA }),
      "build it",
      expect.objectContaining({ chatSessionId: chatA, skipVerification: true })
    );
  });

  it("dispatch inherits worker, never lead", async () => {
    pinWorkerChoice();
    const foreign = repo.createChatSession({ workspaceId: wsB }).id;
    orchestrator.previewDryRun.mockResolvedValue({ branchName: "acp/x" });
    orchestrator.startOrQueue.mockResolvedValue({ task: { id: "task_1", status: "queued" }, run: null });
    const input = { prompt: "fix it" };

    expect((await call("lead", "acp_preview_task", { ...input, chatSessionId: foreign })).isError).toBe(true);
    expect((await call("lead", "acp_dispatch_task", { ...input, chatSessionId: foreign })).isError).toBe(true);

    expect((await call("lead", "acp_preview_task", input)).isError).toBe(false);
    expect((await call("lead", "acp_dispatch_task", input)).data).toEqual({ taskId: "task_1", status: "queued" });

    const scoped = expect.objectContaining({ chatSessionId: chatA, selection: workerSelection });
    expect(orchestrator.previewDryRun).toHaveBeenCalledWith(expect.objectContaining({ id: wsA }), scoped, true);
    expect(orchestrator.startOrQueue).toHaveBeenCalledWith(expect.objectContaining({ id: wsA }), "fix it", scoped);
  });

  it("rejects tool arguments that conflict with the worker pin", async () => {
    pinWorkerChoice();
    orchestrator.previewDryRun.mockResolvedValue({ branchName: "acp/x" });
    orchestrator.startOrQueue.mockResolvedValue({ task: { id: "task_1", status: "queued" }, run: null });
    const startSpec = vi.fn().mockReturnValue({ id: "art_1", payload: { status: "running" } });
    deps.specEngine = { start: startSpec } as unknown as McpServerDeps["specEngine"];
    for (const [tool, input] of [
      ["acp_preview_task", { prompt: "p" }],
      ["acp_dispatch_task", { prompt: "p" }],
      ["acp_run_spec", { request: "p" }]
    ] as const) {
      expect((await call("lead", tool, { ...input, selection: { mode: "auto" } })).isError).toBe(true);
      expect((await call("lead", tool, { ...input, selection: { ...workerSelection, fallback: null } })).isError).toBe(true);
    }
    expect((await call("lead", "acp_dispatch_task", { prompt: "p", membershipId: "lead" })).isError).toBe(true);
    expect((await call("lead", "acp_preview_task", { prompt: "p", provider: "claude-code" })).isError).toBe(true);
    expect(orchestrator.previewDryRun).not.toHaveBeenCalled();
    expect(orchestrator.startOrQueue).not.toHaveBeenCalled();
    expect(startSpec).not.toHaveBeenCalled();
  });

  it("accepts the same worker pin when a tool echoes it", async () => {
    pinWorkerChoice();
    orchestrator.startOrQueue.mockResolvedValue({ task: { id: "task_1", status: "queued" }, run: null });
    const result = await call("lead", "acp_dispatch_task", { prompt: "p", selection: workerSelection });
    expect(result.data).toEqual({ taskId: "task_1", status: "queued" });
    expect(orchestrator.startOrQueue).toHaveBeenCalledWith(
      expect.objectContaining({ id: wsA }), "p", expect.objectContaining({ selection: workerSelection })
    );
  });

  it("a task the lead starts inherits the message's skills", async () => {
    orchestrator.startOrQueue.mockResolvedValue({ task: { id: "task_1", status: "queued" } });
    const pin = { scope: "global" as const, name: "mine", hash: "h1" };
    const named = vi.fn().mockResolvedValue([{ scope: "project", name: "extra" }]);
    deps.turnSkills = (id) => (id === chatA ? [pin] : []);
    deps.skills = { named } as unknown as McpServerDeps["skills"];

    await call("lead", "acp_dispatch_task", { prompt: "build it" });
    expect(orchestrator.startOrQueue.mock.calls[0]![2]).toMatchObject({ pinnedSkills: [pin], skills: [] });
    // The user's choice also decides which skill of that name it is.
    await call("lead", "acp_dispatch_task", { prompt: "build it", skills: ["mine", "extra"] });
    expect(named).toHaveBeenLastCalledWith(["extra"], expect.objectContaining({ id: wsA }));
    expect(orchestrator.startOrQueue.mock.calls[1]![2]).toMatchObject({ pinnedSkills: [pin], skills: [{ scope: "project", name: "extra" }] });

    named.mockRejectedValue(new Error("The skill gone is not available."));
    expect(await call("lead", "acp_dispatch_task", { prompt: "p", skills: ["gone"] })).toMatchObject({ isError: true, text: "The skill gone is not available." });
    expect(orchestrator.startOrQueue).toHaveBeenCalledTimes(2);
  });

  it("reuses the atomically recorded task on a racing dispatch and a new attempt of the same turn", async () => {
    let turnId = "turn-a";
    let attemptId = "attempt-a";
    deps.attemptId = () => attemptId;
    deps.turnId = () => turnId;
    const named = vi.fn().mockResolvedValue([]);
    deps.skills = { named };
    let ready = 0;
    let releaseAll!: () => void;
    const released = new Promise<void>((resolve) => { releaseAll = resolve; });
    orchestrator.startOrQueue.mockImplementation(async (workspace, prompt, options) => {
      if (++ready === 2) releaseAll();
      if (turnId === "turn-a") await released;
      const task = repo.createTask({
        workspaceId: workspace.id, prompt, chatSessionId: options.chatSessionId, selection: options.selection,
        dispatchTurnId: options.dispatchTurnId, dispatchKey: options.dispatchKey
      });
      options.onCreated(task);
      // This never settles on the racing winner.
      return new Promise(() => {});
    });
    const send = (input: Record<string, unknown>) => call("lead", "acp_dispatch_task", input);
    const a = { prompt: "  build it  ", skills: ["mine", "extra", "mine"] };
    const b = { skills: ["extra", "mine"], skipVerification: false, profile: "quick_fix", prompt: "build it" };

    const [first, second] = await Promise.all([send(a), send(b)]);
    expect(first.isError).toBe(false);
    expect(second.data).toEqual(first.data);
    expect(repo.listTasksByChatSession(chatA)).toHaveLength(1);
    expect(named).toHaveBeenCalledWith(["mine", "extra"], expect.objectContaining({ id: wsA }));

    attemptId = "attempt-b";
    expect((await send(a)).data).toEqual(first.data);
    expect(orchestrator.startOrQueue).toHaveBeenCalledTimes(2);

    turnId = "turn-b";
    expect((await send(a)).data.taskId).not.toBe(first.data.taskId);
    expect(repo.listTasksByChatSession(chatA)).toHaveLength(2);
  }, 2_000);

  it("rejects stale attempts, including one that becomes stale while resolving skills", async () => {
    let attemptId = "write-attempt";
    deps.attemptId = () => attemptId;
    deps.turnId = () => "turn-a";
    deps.isReportTurn = () => attemptId === "report-attempt";
    let finishSkills!: () => void;
    const named = vi.fn().mockImplementation(() => new Promise<[]>((resolve) => {
      finishSkills = () => resolve([]);
    }));
    deps.skills = { named };
    orchestrator.startOrQueue.mockResolvedValue({ task: { id: "task_1", status: "queued" }, run: null });

    const oldQuery = queryFor("lead", wsA);
    const dispatched = call("lead", "acp_dispatch_task", { prompt: "build it", skills: ["extra"] });
    await vi.waitFor(() => expect(named).toHaveBeenCalled());
    attemptId = "report-attempt";
    finishSkills();
    expect((await dispatched).isError).toBe(true);
    expect(orchestrator.startOrQueue).not.toHaveBeenCalled();
    expect((await post("lead", oldQuery, "tools/list")).status).toBe(401);
    expect((await post("lead", { workspaceId: wsA, chatSessionId: chatA }, "tools/list")).status).toBe(401);
    expect((await listTools("lead")).map((tool) => tool.name).sort()).toEqual([
      "acp_get_evidence", "acp_list_inbox", "acp_list_tasks", "acp_preview_task", "memory_search", ...TASK_READ_TOOLS, ...INSPECT_TOOLS
    ]);
  });

  it("scopes both task readers to the Lead workspace and validates the activity limit", async () => {
    const own = repo.createTask({ workspaceId: wsA, prompt: "a" });
    const foreign = repo.createTask({ workspaceId: wsB, prompt: "b" });
    for (const name of TASK_READ_TOOLS) {
      expect((await call("lead", name, { taskId: foreign.id })).text).toContain("Task not found in this workspace");
      expect((await call("lead", name, { taskId: own.id })).data).toMatchObject({ status: own.status, runId: null });
    }
    for (const limit of [0, 1.5, 101]) {
      expect((await call("lead", "read_task_activity", { taskId: own.id, limit })).isError).toBe(true);
    }
    expect((await call("lead", "read_task_activity", { taskId: own.id, limit: 100 })).isError).toBe(false);
  });

  it("only offers read-only tools during a worker report turn", async () => {
    deps.isReportTurn = () => true;
    const tools = await listTools("lead");
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "acp_get_evidence", "acp_list_inbox", "acp_list_tasks", "acp_preview_task", "memory_search", ...TASK_READ_TOOLS, ...INSPECT_TOOLS
    ]);
    for (const name of TASK_READ_TOOLS) {
      expect(tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
    const result = await call("lead", "acp_dispatch_task", { prompt: "build it" });
    expect(result.isError).toBe(true);
    expect(orchestrator.startOrQueue).not.toHaveBeenCalled();
  });

  it("runs a spec for the lead chat without waiting, and hides the tool on report turns", async () => {
    pinWorkerChoice();
    const start = vi.fn().mockReturnValue({ id: "art_1", payload: { status: "running" } });
    deps.specEngine = { start } as unknown as McpServerDeps["specEngine"];
    const result = await call("lead", "acp_run_spec", { request: "add export" });
    expect(result.data).toEqual({ specId: "art_1", status: "running" });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: wsA }), { request: "add export", chatSessionId: chatA, selection: workerSelection });
    deps.isReportTurn = () => true;
    expect((await listTools("lead")).map((t) => t.name)).not.toContain("acp_run_spec");
  });

  it("the lead can propose a skill but not install it", async () => {
    const propose = vi.fn().mockResolvedValue({ id: "req_1", name: "demo", hasScripts: true, preview: "# text", status: "pending" });
    deps.installer = { propose };
    const url = "https://github.com/acme/app/tree/main/skills/demo";

    const result = await call("lead", "acp_propose_skill", { url });

    expect(result.data).toEqual({
      requestId: "req_1", name: "demo", hasScripts: true,
      note: "Waiting for the user to approve. Nothing is installed yet."
    });
    expect(propose).toHaveBeenCalledWith(url, { workspaceId: wsA, chatSessionId: chatA });
    const names = (await listTools("lead")).map((t) => t.name);
    expect(names.filter((name) => /skill|install|approve/.test(name))).toEqual(["acp_propose_skill"]);
  });

  it("a report turn cannot propose", async () => {
    const propose = vi.fn();
    deps.installer = { propose };
    deps.isReportTurn = () => true;
    expect((await listTools("lead")).map((t) => t.name)).not.toContain("acp_propose_skill");
    expect((await call("lead", "acp_propose_skill", { url: "https://github.com/a/b" })).isError).toBe(true);
    expect(propose).not.toHaveBeenCalled();
  });

  it("a worker has no propose tool", async () => {
    deps.installer = { propose: vi.fn() };
    expect((await listTools("worker")).map((t) => t.name).sort()).toEqual(MEMORY_TOOLS);
  });

  it("reports orchestrator failures as tool errors", async () => {
    orchestrator.startOrQueue.mockRejectedValue(new Error("No eligible provider membership is available"));
    const result = await call("lead", "acp_dispatch_task", { prompt: "build it" });
    expect(result).toMatchObject({ isError: true, text: "No eligible provider membership is available" });
  });

  it("steers only tasks of the scoped workspace", async () => {
    const own = repo.createTask({ workspaceId: wsA, prompt: "a" });
    const foreign = repo.createTask({ workspaceId: wsB, prompt: "b" });
    orchestrator.steerTask.mockResolvedValue({ runId: "run_2" });

    expect((await call("lead", "acp_steer_task", { taskId: foreign.id, instruction: "stop" })).isError).toBe(true);
    expect(orchestrator.steerTask).not.toHaveBeenCalled();
    expect((await call("lead", "acp_steer_task", { taskId: own.id, instruction: "go" })).data).toEqual({ ok: true, runId: "run_2" });
  });

  it("limits steering instructions to 4000 characters and returns a null run for a queued task", async () => {
    const task = repo.createTask({ workspaceId: wsA, prompt: "fix it", queuedStart: {} });
    orchestrator.steerTask.mockResolvedValue({ runId: null });
    const steer = (instruction: string) => call("lead", "acp_steer_task", { taskId: task.id, instruction });
    expect((await steer("x".repeat(4001))).isError).toBe(true);
    expect(orchestrator.steerTask).not.toHaveBeenCalled();
    expect((await steer("x".repeat(4000))).data).toEqual({ ok: true, runId: null });
  });

  it("returns the latest artifact only for tasks of the scoped workspace", async () => {
    const own = repo.createTask({ workspaceId: wsA, prompt: "private prompt" });
    const foreign = repo.createTask({ workspaceId: wsB, prompt: "b" });
    repo.createArtifact({ taskId: own.id, kind: "evidence_bundle", title: "e", payload: { checks: [] } });

    const result = await call("lead", "acp_get_evidence", { taskId: own.id });
    expect(result.data.task).toMatchObject({ id: own.id, status: "queued" });
    expect(result.data.task).not.toHaveProperty("prompt");
    expect(result.data.evidence).toMatchObject({ kind: "evidence_bundle", payload: { checks: [] } });
    expect((await call("lead", "acp_get_evidence", { taskId: foreign.id })).isError).toBe(true);
  });

  it("lists inbox items of the scoped workspace only", async () => {
    for (const workspaceId of [wsA, wsB]) {
      const task = repo.createTask({ workspaceId, prompt: "p" });
      repo.createInboxItem({ taskId: task.id, kind: "permission", title: workspaceId, detail: "d" });
    }
    const all = await call("lead", "acp_list_inbox", {});
    expect(all.data.items.map((i: { title: string }) => i.title)).toEqual([wsA]);
    expect((await call("lead", "acp_list_inbox", { status: "approved" })).data.items).toEqual([]);
  });

  it.each<[string, Scope, () => Record<string, string>]>([
    ["missing workspaceId", "worker", () => ({})],
    ["unknown workspaceId", "worker", () => ({ workspaceId: "ws_nope" })],
    ["missing chatSessionId", "lead", () => ({ workspaceId: wsA })],
    ["unknown chatSessionId", "lead", () => ({ workspaceId: wsA, chatSessionId: "chat_nope" })],
    ["foreign chatSessionId", "lead", () => ({ workspaceId: wsB, chatSessionId: chatA })]
  ])("returns 400 for %s", async (_label, scope, query) => {
    expect((await post(scope, query(), "tools/list")).status).toBe(400);
  });
});
