import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityCliAdapter, ClaudeCodeAdapter, CodexCliAdapter } from "@acp/adapters";
import { snapshotSkill } from "@acp/core";
import type { WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createSecurityMiddleware, scopeMcpToken } from "../server/auth-middleware.js";
import { handleMcpHttpRequest, type McpServerDeps } from "./mcp-server.js";
import { skillsReadByEvent } from "./skill-tools.js";

const SECRET = "sk-1234567890abcdef123456";

let dir: string;
let db: ReturnType<typeof openDatabase>;
let repo: DaemonRepository;
let broadcasts: WsServerMessage[];
let deps: McpServerDeps;
let workspaceId: string;
let taskId: string;
let runId: string;
let hash: string;

const newRun = (task = taskId) =>
  repo.createTaskRun({ taskId: task, provider: "claude-code", pid: null, model: null, logPath: path.join(dir, "run.jsonl") }).id;

async function freeze(name: string, files: Record<string, string | Buffer> = {}) {
  const source = path.join(dir, "source", name);
  const all = { "SKILL.md": `---\nname: ${name}\ndescription: about ${name}\n---\nDo ${name}. key ${SECRET}\n`, ...files };
  for (const [file, content] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), content);
  }
  return (await snapshotSkill(source, path.join(dir, "skill-snapshots"))).hash;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-skill-tools-"));
  db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  repo = new DaemonRepository(db);
  broadcasts = [];
  deps = {
    repo, dataDir: dir, onBroadcast: (msg) => broadcasts.push(msg),
    orchestrator: {} as McpServerDeps["orchestrator"]
  };
  workspaceId = repo.createWorkspace({ name: "a", rootPath: path.join(dir, "a") }).id;
  taskId = repo.createTask({ workspaceId, prompt: "p" }).id;
  runId = newRun();
  hash = await freeze("bug-fix", { "notes/steps.md": `step one ${SECRET}`, "logo.bin": Buffer.from([0, 255, 254]) });
  await freeze("not-mine");
  repo.skills.saveRunSkills(runId, [{ scope: "builtin", name: "bug-fix", hash, selected: false }]);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Query = Record<string, string>;

function request(query: Query, method: string, params: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://127.0.0.1/mcp/worker?${new URLSearchParams(query)}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
}

async function call(name: string, args: Record<string, unknown>, query: Query = { workspaceId, runId }) {
  const response = await handleMcpHttpRequest("worker", request(query, "tools/call", { name, arguments: args }), deps);
  const { result } = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = result.content[0]!.text;
  return { isError: result.isError ?? false, text, data: result.isError ? null : JSON.parse(text) };
}

async function listTools(query: Query) {
  const response = await handleMcpHttpRequest("worker", request(query, "tools/list", {}), deps);
  const body = (await response.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
  return body.result.tools;
}

const used = () => repo.listEventsByTask(taskId).filter((e) => e.type === "skill.used");

describe("skill tools", () => {
  it("returns only the skills of this run", async () => {
    const got = await call("get_skill", { name: "bug-fix" });
    expect(got.data).toMatchObject({ name: "bug-fix", files: ["logo.bin", "notes/steps.md"] });
    expect(got.data.instructions).toContain("Do bug-fix.");
    expect(got.text).not.toContain(SECRET);

    const file = await call("get_skill_file", { name: "bug-fix", relativePath: "notes/steps.md" });
    expect(file.data.content).toContain("step one");
    expect(file.text).not.toContain(SECRET);

    expect((await call("get_skill", { name: "not-mine" })).isError).toBe(true);
    expect((await call("get_skill_file", { name: "not-mine", relativePath: "SKILL.md" })).isError).toBe(true);
    expect((await call("get_skill_file", { name: "bug-fix", relativePath: "missing.md" })).isError).toBe(true);
    expect((await call("get_skill_file", { name: "bug-fix", relativePath: "logo.bin" })).isError).toBe(true);
  });

  it("does not return a file that would fill the agent's context", async () => {
    const big = await freeze("big-ref", { "ref.txt": "x".repeat(256 * 1024 + 1) });
    repo.skills.saveRunSkills(runId, [{ scope: "builtin", name: "big-ref", hash: big, selected: false }]);
    const result = await call("get_skill_file", { name: "big-ref", relativePath: "ref.txt" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Read it in parts at");
    expect(result.text).toContain("ref.txt");
  });

  it("refuses a path with dot dot or a drive letter", async () => {
    fs.writeFileSync(path.join(dir, "secret.txt"), "outside");
    for (const relativePath of ["../../secret.txt", "notes/../SKILL.md", "C:/Windows/win.ini", "c:secret.txt", "/etc/passwd", "notes\\steps.md"]) {
      const result = await call("get_skill_file", { name: "bug-fix", relativePath });
      expect(result, relativePath).toMatchObject({ isError: true });
      expect(result.text).toContain("Not a safe path");
    }
    expect(used()).toEqual([]);
  });

  it("takes a path as it is and masks a secret in the refusal", async () => {
    for (const relativePath of [" notes/steps.md", "notes/steps.md\n"]) {
      expect(await call("get_skill_file", { name: "bug-fix", relativePath }), relativePath).toMatchObject({ isError: true });
    }
    const refused = await call("get_skill_file", { name: "bug-fix", relativePath: `../${SECRET}` });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toContain("[REDACTED_SECRET]");
    expect(refused.text).not.toContain(SECRET);
    expect((await call("get_skill_file", { name: "bug-fix", relativePath: "a".repeat(2_000) })).text).not.toContain("No such file");
  });

  it("serves the bytes that were checked, not what is in the file afterwards", async () => {
    const file = path.join(dir, "skill-snapshots", hash, "notes", "steps.md");
    const realpath = fs.realpathSync.native;
    // The path check runs after the folder was hashed.
    const spy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((target: string) => {
      if (fs.readFileSync(file, "utf8") !== "SWAPPED" && target.endsWith(hash)) fs.writeFileSync(file, "SWAPPED");
      return realpath(target);
    }) as typeof realpath);
    const got = await call("get_skill_file", { name: "bug-fix", relativePath: "notes/steps.md" });
    spy.mockRestore();
    expect(fs.readFileSync(file, "utf8")).toBe("SWAPPED");
    expect(got.data.content).toContain("step one");
  });

  it("refuses a snapshot that no longer matches its hash", async () => {
    fs.writeFileSync(path.join(dir, "skill-snapshots", hash, "notes", "steps.md"), "changed");
    expect((await call("get_skill", { name: "bug-fix" })).isError).toBe(true);
    expect(used()).toEqual([]);
  });

  it("offers two read-only tools to a run, and none without one", async () => {
    const tools = await listTools({ workspaceId, runId });
    expect(tools.filter((t) => t.name.startsWith("get_skill")).map((t) => [t.name, t.annotations?.readOnlyHint]))
      .toEqual([["get_skill", true], ["get_skill_file", true]]);
    expect((await listTools({ workspaceId })).map((t) => t.name)).not.toContain("get_skill");
  });

  it("refuses a run of another project", async () => {
    const other = repo.createWorkspace({ name: "b", rootPath: path.join(dir, "b") }).id;
    for (const query of [{ workspaceId: other, runId }, { workspaceId, runId: "run_nope" }]) {
      expect((await handleMcpHttpRequest("worker", request(query, "tools/list", {}), deps)).status).toBe(400);
    }
  });

  it("refuses a changed run id in the address", async () => {
    const app = new Hono()
      .use(createSecurityMiddleware("app-token", { worker: "worker-secret", lead: "lead-secret" }))
      .all("/mcp/worker", (c) => handleMcpHttpRequest("worker", c.req.raw, deps));
    const token = scopeMcpToken("worker-secret", new URLSearchParams({ workspaceId, runId }));
    const status = async (query: Query) =>
      (await app.request(request(query, "tools/list", {}, { host: "127.0.0.1", authorization: `Bearer ${token}` }))).status;
    expect(await status({ workspaceId, runId })).toBe(200);
    expect(await status({ workspaceId, runId: newRun() })).toBe(401);
    expect(await status({ workspaceId })).toBe(401);
  });

  it("records one use per run", async () => {
    await call("get_skill", { name: "bug-fix" });
    await call("get_skill", { name: "bug-fix" });
    await call("get_skill_file", { name: "bug-fix", relativePath: "notes/steps.md" });
    expect(used().map((e) => [e.runId, e.payload])).toEqual([[runId, { name: "bug-fix" }]]);
    expect(broadcasts).toEqual([{ kind: "event", event: used()[0] }]);

    const next = newRun();
    repo.skills.saveRunSkills(next, [{ scope: "builtin", name: "bug-fix", hash, selected: true }]);
    await call("get_skill", { name: "bug-fix" }, { workspaceId, runId: next });
    expect(used().map((e) => e.runId)).toEqual([runId, next]);
  });

  it("the cross review tool list does not hide the skill tools", async () => {
    const names = (await listTools({ workspaceId, runId, tools: "memory_search" })).map((t) => t.name);
    expect(names.sort()).toEqual(["get_skill", "get_skill_file", "memory_search"]);
  });

  it("notices a read by path", () => {
    const skills = [{ name: "bug-fix", hash }, { name: "other", hash: "b".repeat(64) }];
    const posix = `/data/skill-snapshots/${hash}/SKILL.md`;
    const windows = `C:\\Users\\a\\data\\skill-snapshots\\${hash}\\SKILL.md`;
    const reads = [
      new ClaudeCodeAdapter().parseLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: windows } }] } }), "stdout"),
      new CodexCliAdapter().parseLine(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: `cat "${posix}"`, exit_code: 0 } }), "stdout"),
      new AntigravityCliAdapter().parseLine(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "DONE", tool_info: { parameters: { AbsolutePath: posix } } } }), "stdout")
    ];
    for (const event of reads) expect(skillsReadByEvent(event, skills)).toEqual(["bug-fix"]);

    // Only what a tool was asked to do counts: not what the agent says, or what a tool printed.
    const talk = [
      { type: "assistant", message: { content: [{ type: "text", text: `see ${posix}` }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: posix }] } },
      { type: "item.completed", item: { type: "command_execution", command: "env", aggregated_output: posix } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: `/data/skill-snapshots/${hash}ff/SKILL.md` } }] } }
    ];
    for (const line of talk) {
      expect(skillsReadByEvent(new ClaudeCodeAdapter().parseLine(JSON.stringify(line), "stdout"), skills)).toEqual([]);
    }
  });

  it("does not take a path that a tool only writes down for a read", () => {
    const skills = [{ name: "bug-fix", hash }];
    const at = `/data/skill-snapshots/${hash}/SKILL.md`;
    const claude = (name: string, input: object) => ({ message: { content: [{ type: "tool_use", name, input }] } });
    const agy = (name: string, parameters: object) => ({ step_update: { tool_name: name, tool_info: { name, parameters } } });
    const written = [
      claude("Write", { file_path: "/repo/a.md", content: at }),
      claude("Edit", { file_path: "/repo/a.md", old_string: "x", new_string: at }),
      claude("NotebookEdit", { notebook_path: "/repo/a.ipynb", new_source: at }),
      claude("mcp__acp__memory_add", { title: "t", content: at }),
      agy("write_to_file", { TargetFile: "/repo/a.md", CodeContent: at }),
      agy("replace_file_content", { TargetFile: "/repo/a.md", ReplacementContent: at }),
      { item: { type: "mcp_tool_call", tool: "memory_add", arguments: { content: at } } }
    ];
    for (const data of written) expect(skillsReadByEvent({ data }, skills), JSON.stringify(data)).toEqual([]);
    expect(skillsReadByEvent({ data: claude("Bash", { command: `cat ${at}` }) }, skills)).toEqual(["bug-fix"]);
    expect(skillsReadByEvent({ data: agy("view_file", { AbsolutePath: at }) }, skills)).toEqual(["bug-fix"]);
  });
});
