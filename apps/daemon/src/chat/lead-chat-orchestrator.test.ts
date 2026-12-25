import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterContract, AdapterRunInput, WsServerMessage } from "@acp/shared";
import { ProvidersConfigLoader } from "@acp/core";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { MAX_PROMPT_CHARS, promptCost } from "@acp/shared";
import { buildLeadHandoffPrompt } from "./lead-chat-handoff.js";
import { SkillService } from "../skills/skill-service.js";
import { LeadChatOrchestrator } from "./lead-chat-orchestrator.js";

interface Call {
  kind: "new" | "resume";
  adapter: string;
  input: AdapterRunInput & { sessionId?: string };
  mcpConfig: string | null;
}

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let pool: ProviderPool;
let lead: LeadChatOrchestrator;
let calls: Call[];
let scripts: string[];
let broadcasts: WsServerMessage[];
let onCall: ((call: Call) => void) | null;
let workspace: ReturnType<DaemonRepository["createWorkspace"]>;

const reply = (text: string, sid = "ext-1") => `console.log(JSON.stringify({ sid: "${sid}", text: "${text}" }));`;
const rateLimited = `console.error("429 rate limit"); process.exitCode = 1;`;
const gated = (file: string, text: string) =>
  `const fs=require("node:fs");const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(file)})){clearInterval(t);${reply(text)}}},20);`;

function fakeAdapter(id: string, agyMcp = false): AdapterContract {
  const build = (kind: Call["kind"], input: Call["input"]) => {
    const call: Call = {
      kind,
      adapter: id,
      input,
      mcpConfig: input.mcpConfigFile ? fs.readFileSync(input.mcpConfigFile, "utf8") : null
    };
    calls.push(call);
    onCall?.(call);
    return { command: process.execPath, args: ["-e", scripts.shift() ?? reply("ok")], cwd: input.cwd };
  };
  return {
    id,
    binary: "fake",
    capabilities: {
      supportsJsonStream: true,
      supportsMidFlightSteering: false,
      supportsSessionResume: true,
      supportsMcpInjection: agyMcp || id !== "antigravity-cli",
      supportsEffortFlag: false,
      supportsApprovalHook: false
    },
    buildCommand: (input) => build("new", input),
    buildResumeCommand: (input) => build("resume", input),
    parseLine: (line, stream) => {
      if (stream === "stderr") return { type: "run.error", summary: line, data: {}, highSignal: true };
      const data = JSON.parse(line) as { sid: string; text: string };
      return { type: "run.output", summary: data.text, data, highSignal: true, externalSessionId: data.sid };
    },
    healthCheck: async () => ({ ok: true, version: "test", error: null }),
    classifyError: (text) => ({
      errorClass: /rate limit/.test(text) ? "rate_limit" : "unknown",
      retryAfterSec: null,
      matchedRule: null,
      summary: text
    })
  };
}

function createLead(memberships: Array<[string, string]>, resolveAdapter = fakeAdapter as (id: string) => AdapterContract): void {
  const file = path.join(dir, "providers.yaml");
  const rows = memberships.map(
    ([id, adapter], i) =>
      `  - { id: ${id}, adapter: ${adapter}, label: ${id}, binary: fake, priority: ${i + 1}, concurrencyLimit: 1 }\n`
  );
  fs.writeFileSync(file, `version: 1\nmemberships:\n${rows.join("")}errorRules: {}\n`, "utf8");
  pool = new ProviderPool(repo, new ProvidersConfigLoader(file));
  lead = new LeadChatOrchestrator({
    repo,
    providerPool: pool,
    dataDir: dir,
    resolveAdapter,
    onBroadcast: (msg) => broadcasts.push(msg),
    getMcpEndpoint: () => ({ baseUrl: "http://127.0.0.1:1", token: "t".repeat(64) }),
    skills: new SkillService({ repo, providerPool: pool, dataDir: dir, builtinDir: path.join(dir, "builtin"), home: path.join(dir, "home") })
  });
}

function writeSkill(name: string, body: string) {
  const folder = path.join(dir, "skills", name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`);
  return { scope: "global" as const, name };
}

const newSession = (autoWake = false) => lead.createSession(workspace, { title: "Chat", autoWake });

function settledTask(chatSessionId: string) {
  const task = repo.createTask({ workspaceId: workspace.id, prompt: "worker job", chatSessionId });
  repo.createArtifact({
    taskId: task.id,
    kind: "evidence_bundle",
    title: "Evidence",
    payload: { checks: [], audit: null, riskyFiles: ["marker.ts"], diffLineCount: 3 }
  });
  return repo.updateTaskStatus(task.id, "ready_to_merge")!;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lead-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  workspace = repo.createWorkspace({ name: "w", rootPath: dir });
  calls = [];
  scripts = [];
  broadcasts = [];
  onCall = null;
  createLead([["claude-a", "claude-code"], ["codex-b", "codex-cli"]]);
});

afterEach(async () => {
  await lead.stopAll();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("LeadChatOrchestrator", () => {
  it("runs a read-only, non-nested turn without a worker slot and cleans up MCP config", async () => {
    const session = newSession();
    onCall = () => {
      expect(pool.getState("claude-a")?.activeRuns).toBe(0);
      expect(pool.selectMembership()?.id).toBe("claude-a");
    };
    const result = await lead.sendMessage(session.id, "hello");

    const [call] = calls;
    expect(call!.input).toMatchObject({ cwd: workspace.rootPath, readOnly: true });
    expect(call!.input.prompt).toContain("acp_run_spec");
    expect(call!.input.prompt).toContain("acp_propose_skill");
    expect(call!.input.mcpBridge?.env.ACP_MCP_URL).toContain("/mcp/lead?");
    expect(call!.input.mcpBridge?.env.ACP_MCP_URL).toContain(`chatSessionId=${session.id}`);
    expect(fs.existsSync(call!.input.mcpBridge!.args[0]!)).toBe(true);
    expect(call!.mcpConfig).toContain("ACP_MCP_TOKEN");
    expect(fs.existsSync(call!.input.mcpConfigFile!)).toBe(false);
    expect(result.message).toMatchObject({ role: "assistant", content: "ok", membershipId: "claude-a" });
    expect(result.session).toMatchObject({ status: "idle", externalSessionId: "ext-1" });
    expect(repo.listChatMessages(session.id).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(broadcasts.map((m) => m.kind)).toContain("chat.chunk");
  });

  it("prefers an MCP-capable membership and never injects MCP into one without support", async () => {
    createLead([["agy-a", "antigravity-cli"], ["codex-b", "codex-cli"]]);
    await lead.sendMessage(newSession().id, "hi");
    expect(calls[0]!.adapter).toBe("codex-cli");

    createLead([["agy-a", "antigravity-cli"]]);
    await lead.sendMessage(newSession().id, "hi");
    expect(calls[1]!.input.mcpBridge).toBeUndefined();
    expect(calls[1]!.input.mcpConfigFile).toBeUndefined();
  });

  it("runs an agy lead outside the repo with a secret-free MCP config", async () => {
    createLead([["agy-a", "antigravity-cli"]], (id) => fakeAdapter(id, true));
    await lead.sendMessage(newSession().id, "hi");
    const { input } = calls[0]!;
    expect(input.cwd).not.toBe(workspace.rootPath);
    expect(input.addDirs).toEqual([workspace.rootPath]);
    expect(input.prompt).toContain(workspace.rootPath);
    const config = fs.readFileSync(path.join(input.cwd, ".agents", "mcp_config.json"), "utf8");
    expect(config).not.toContain(input.mcpBridge!.env.ACP_MCP_TOKEN);
    expect(fs.existsSync(path.join(workspace.rootPath, ".agents"))).toBe(false);
  });

  it("fits the agy lead's handoff together with the project line", async () => {
    createLead([["agy-a", "antigravity-cli"]], (id) => fakeAdapter(id, true));
    const session = newSession();
    repo.createChatMessage({ chatSessionId: session.id, role: "user", content: "h".repeat(800), linkedTaskIds: [], membershipId: null });
    const overhead = promptCost(buildLeadHandoffPrompt({
      messages: repo.listChatMessages(session.id), tasks: [], userMessage: "", reason: "Continuing an existing conversation"
    }));
    // Fits to the last character without the project line.
    await lead.sendMessage(session.id, `${"q".repeat(MAX_PROMPT_CHARS - overhead - " END OF REQUEST".length)} END OF REQUEST`);
    const { prompt } = calls[0]!.input;
    expect(prompt).toMatch(/^Project directory: /);
    expect(prompt).toContain("END OF REQUEST");
    expect(prompt).not.toContain("prompt truncated");
  });

  it("resumes the captured external session on the second turn", async () => {
    const session = newSession();
    await lead.sendMessage(session.id, "one");
    await lead.sendMessage(session.id, "two");
    expect(calls[1]!.kind).toBe("resume");
    expect(calls[1]!.input).toMatchObject({ sessionId: "ext-1", prompt: "two", readOnly: true });
  });

  it("fails over on rate_limit with a handoff built from SQLite history", async () => {
    const session = newSession();
    await lead.sendMessage(session.id, "remember the blue plan");
    scripts = [rateLimited, reply("recovered", "ext-2")];
    const result = await lead.sendMessage(session.id, "continue");

    expect(calls[2]).toMatchObject({ kind: "new", adapter: "codex-cli" });
    expect(calls[2]!.input.prompt).toContain("Lead Failover Handoff");
    expect(calls[2]!.input.prompt).toContain("remember the blue plan");
    expect(result.session).toMatchObject({ status: "idle", membershipId: "codex-b", externalSessionId: "ext-2" });
    expect(result.message.content).toBe("recovered");
    expect(pool.getState("claude-a")?.cooldownUntil).not.toBeNull();
    expect(broadcasts.some((m) => m.kind === "chat.session.updated" && m.session.status === "failed")).toBe(false);
  });

  it("links exactly the tasks created during the turn", async () => {
    const session = newSession();
    repo.createTask({ workspaceId: workspace.id, prompt: "earlier", chatSessionId: session.id });
    let dispatched = "";
    onCall = () => {
      dispatched = repo.createTask({ workspaceId: workspace.id, prompt: "during", chatSessionId: session.id }).id;
    };
    const result = await lead.sendMessage(session.id, "dispatch");
    expect(result.message.linkedTaskIds).toEqual([dispatched]);
  });

  it("keeps secrets out of a title taken from the first message", () => {
    const session = lead.createSession(workspace, { title: "deploy with ghp_abcdefghijklmnopqrstuvwxyz0123456789", autoWake: false });
    expect(session.title).not.toContain("ghp_abcdefghij");
  });

  it("validates membership changes and restarts with a handoff after one", async () => {
    expect(() => lead.createSession(workspace, { title: "x", autoWake: false, membershipId: "nope" })).toThrow(
      expect.objectContaining({ code: "BAD_REQUEST" })
    );
    const session = newSession();
    await lead.sendMessage(session.id, "first");
    expect(() => lead.updateSession(session.id, { membershipId: "nope" })).toThrow(
      expect.objectContaining({ code: "BAD_REQUEST" })
    );
    expect(lead.updateSession(session.id, { membershipId: "codex-b" })).toMatchObject({
      adapter: "codex-cli",
      externalSessionId: null
    });
    await lead.sendMessage(session.id, "second");
    expect(calls[1]).toMatchObject({ kind: "new", adapter: "codex-cli" });
    expect(calls[1]!.input.prompt).toContain("Lead Failover Handoff");
  });

  it("rejects concurrent turns with CONFLICT and can stop the active one", async () => {
    const session = newSession();
    scripts = [gated(path.join(dir, "never"), "late")];
    const first = lead.sendMessage(session.id, "one");
    await expect(lead.sendMessage(session.id, "two")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(lead.summarizeTask(session.id, settledTask(session.id).id)).rejects.toMatchObject({ code: "CONFLICT" });
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(await lead.stopSession(session.id)).toBe(true);
    expect((await first).session.status).toBe("idle");
    expect(await lead.stopSession(session.id)).toBe(false);
  });

  it("does not auto-wake for a worker that settles while the turn is being stopped", async () => {
    const session = newSession(true);
    scripts = [gated(path.join(dir, "never"), "late")];
    const first = lead.sendMessage(session.id, "work");
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    const stopped = lead.stopSession(session.id);
    const task = settledTask(session.id);
    lead.handleWorkerSettled(task);
    await stopped;
    await first;
    expect(calls).toHaveLength(1);
    expect(repo.listChatMessages(session.id).at(-1)).toMatchObject({ role: "system", linkedTaskIds: [task.id] });
    expect(repo.getChatSession(session.id)?.status).toBe("idle");
  });

  it("tells the fallback membership which tasks were already dispatched", async () => {
    const session = newSession();
    scripts = [rateLimited, reply("ok")];
    let dispatched = "";
    onCall = () => {
      dispatched ||= repo.createTask({ workspaceId: workspace.id, prompt: "p", chatSessionId: session.id }).id;
    };
    await lead.sendMessage(session.id, "start it");
    expect(calls[1]!.input.prompt).toContain(`do not dispatch again: ${dispatched}`);
  });

  it("auto-wakes with evidence only, queueing while a turn is running", async () => {
    const session = newSession(true);
    const release = path.join(dir, "release");
    scripts = [gated(release, "done"), reply("report")];
    const reportTurns: boolean[] = [];
    onCall = () => reportTurns.push(lead.isReportTurn(session.id));
    const first = lead.sendMessage(session.id, "work");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    lead.handleWorkerSettled(settledTask(session.id));
    expect(calls).toHaveLength(1);
    fs.writeFileSync(release, "");
    await first;

    await vi.waitFor(() => expect(repo.listChatMessages(session.id).at(-1)?.content).toBe("report"));
    expect(reportTurns).toEqual([false, true]);
    expect(calls[1]!.input.prompt).toContain("marker.ts");
    expect(repo.listChatMessages(session.id).filter((m) => m.role === "user")).toHaveLength(1);
  });

  it("skips auto-wake when disabled but summarizes on demand", async () => {
    const session = newSession(false);
    const task = settledTask(session.id);
    lead.handleWorkerSettled(task);
    expect(calls).toHaveLength(0);
    const result = await lead.summarizeTask(session.id, task.id);
    expect(result.message.role).toBe("assistant");
    expect(calls[0]!.input.prompt).toContain(task.id);
  });

  it("puts the message's skills into that turn only and stores what the user wrote", async () => {
    const mine = writeSkill("mine", "Body of mine");
    writeSkill("other", "Body of other");
    const session = newSession();
    onCall = () => expect(lead.turnSkills(session.id).map((s) => s.name)).toEqual(calls.length === 2 ? [] : ["mine"]);
    await lead.sendMessage(session.id, "hello", [mine]);
    await lead.sendMessage(session.id, "again");
    await lead.sendMessage(session.id, "and now", [mine]);

    const [first, second, third] = calls.map((call) => call.input) as [AdapterRunInput, AdapterRunInput, AdapterRunInput];
    const order = ["Body of mine", "- other: About other", "# User\nhello"].map((part) => first.prompt.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(first.addDirs).toHaveLength(2);
    expect(fs.readFileSync(path.join(first.addDirs![0]!, "SKILL.md"), "utf8")).toContain("Body of mine");
    expect(second.prompt).toBe("again");
    expect(third.prompt).toMatch(/^and now\n\n# Selected skills/);
    expect(repo.listChatMessages(session.id).filter((m) => m.role === "user").map((m) => m.content)).toEqual(["hello", "again", "and now"]);
    expect(lead.turnSkills(session.id)).toEqual([]);
  });

  it("a lead handoff drops old history before the chosen skill", async () => {
    const mine = writeSkill("mine", `${"x".repeat(18_000)} END OF SKILL`);
    const session = newSession();
    for (let i = 0; i < 12; i++) repo.createChatMessage({ chatSessionId: session.id, role: "user", content: `old-${i} ${"h".repeat(790)}`, linkedTaskIds: [], membershipId: null });
    scripts = [rateLimited];
    await lead.sendMessage(session.id, `go ${"q".repeat(3_000)} END OF REQUEST`, [mine]);
    expect(calls).toHaveLength(2);
    for (const { input } of calls) {
      expect(input.prompt).toContain("END OF SKILL");
      expect(input.prompt).toContain("END OF REQUEST");
      expect(input.prompt).not.toContain("old-0 ");
      expect(input.prompt).not.toContain("prompt truncated");
    }
  });

  it("refuses skills that do not fit or are gone, before the message is stored", async () => {
    const big = writeSkill("big", "x".repeat(16_000));
    const session = newSession();
    await expect(lead.sendMessage(session.id, "m".repeat(8_000), [big])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(lead.sendMessage(session.id, "hi", [{ scope: "global", name: "gone" }])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(repo.listChatMessages(session.id)).toEqual([]);
    expect(repo.getChatSession(session.id)?.status).toBe("idle");
  });
});
