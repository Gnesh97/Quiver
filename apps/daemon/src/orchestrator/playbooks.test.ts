import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorktreeManager } from "@acp/core";
import type { Task, VerifyCheckResult } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { createDaemonApp } from "../server/app.js";
import { Playbooks } from "./playbooks.js";
import { RunOrchestrator } from "./run-orchestrator.js";

const tmpDirs: string[] = [];
const dbs: { close(): void }[] = [];

afterEach(() => {
  while (dbs.length > 0) dbs.pop()!.close();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const failed = (outputTail: string): VerifyCheckResult =>
  ({ name: "test", command: "node check.js", ok: false, exitCode: 1, outputTail, durationMs: 1 });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-playbooks-"));
  tmpDirs.push(dir);
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  dbs.push(db);
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "w", rootPath: dir, mainBranch: "main" });
  const broadcast = vi.fn();
  const playbooks = new Playbooks({ repo, store: repo.insights, onBroadcast: broadcast });
  const task = (): Task => repo.createTask({ workspaceId: workspace.id, prompt: "p" });
  const repeat = () => [task(), task(), task()].forEach((t) => playbooks.record(t, [failed("Error: no database")]));
  const agents = path.join(dir, "AGENTS.md");
  const save = (content = "Start the database first.", target: "notes" | "agents" = "agents") => {
    repeat();
    const [suggestion] = playbooks.list(workspace.id);
    playbooks.save(workspace.id, suggestion!.signature, { title: "No database", content, target });
  };
  return { dir, repo, workspace, playbooks, broadcast, task, repeat, agents, save };
}

describe("repeated problems", () => {
  it("suggests once after three different tasks", () => {
    const { playbooks, workspace, task, broadcast } = setup();
    playbooks.record(task(), [failed("Error: no database")]);
    playbooks.record(task(), [failed("Error: no database"), { ...failed("fine"), ok: true }]);
    expect(playbooks.list(workspace.id)).toEqual([]);
    playbooks.record(task(), [failed("Error: no database")]);
    expect(playbooks.list(workspace.id)).toEqual([
      { signature: expect.any(String), title: "Error: no database", sample: "Error: no database", taskCount: 3 }
    ]);
    expect(broadcast).toHaveBeenLastCalledWith({ kind: "playbooks.updated", workspaceId: workspace.id });
  });

  it("does not count one task three times", () => {
    const { playbooks, workspace, task } = setup();
    const one = task();
    for (let i = 0; i < 3; i++) playbooks.record(one, [failed("Error: no database")]);
    expect(playbooks.list(workspace.id)).toEqual([]);
  });

  it("saves to project notes with one call", async () => {
    const { dir, repo, workspace, playbooks, repeat } = setup();
    const token = "c".repeat(64);
    const worktreeManager = new WorktreeManager();
    const orchestrator = new RunOrchestrator({ repo, worktreeManager, dataDir: dir });
    const { app } = createDaemonApp({ repo, orchestrator, worktreeManager, token, dataDir: dir, playbooks });
    const headers = { Host: "127.0.0.1:4000", Authorization: `Bearer ${token}` };
    const url = `http://127.0.0.1:4000/api/workspaces/${workspace.id}/playbooks`;
    repeat();
    const { playbooks: [suggestion] } = await (await app.request(url, { headers })).json() as { playbooks: { signature: string }[] };
    const post = (action: string, body?: unknown, signature = suggestion!.signature) =>
      app.request(`${url}/${signature}/${action}`, { method: "POST", headers, body: body ? JSON.stringify(body) : undefined });
    expect((await post("save", { title: "t", content: "", target: "notes" })).status).toBe(400);
    expect((await post("save", { title: "t", content: "c", target: "notes" }, "0000000000000000")).status).toBe(404);
    expect((await post("save", { title: "No database", content: "Start it first.", target: "notes" })).status).toBe(200);
    expect(repo.listMemoryItems(workspace.id)).toMatchObject([{ kind: "error_fix", title: "No database", content: "Start it first." }]);
    expect(playbooks.list(workspace.id)).toEqual([]);
  });

  it("creates AGENTS.md when there is none", () => {
    const { agents, save } = setup();
    save();
    expect(fs.readFileSync(agents, "utf8")).toBe("## Repeated problems\n\n### No database\n\nStart the database first.\n");
  });

  it("appends to AGENTS.md and keeps what was there", () => {
    const { agents, save } = setup();
    const before = "\uFEFF# Rules\n\nKeep it small. Türkçe.";
    fs.writeFileSync(agents, before, "utf8");
    save();
    expect(fs.readFileSync(agents, "utf8")).toBe(`${before}\n\n## Repeated problems\n\n### No database\n\nStart the database first.\n`);
  });

  it("adds under the existing heading", () => {
    const { agents, save } = setup();
    const head = "# Rules\n\n## Repeated problems\n\n### Old\n\nold note\n```\n## not a heading\n```\n\n";
    const tail = "## Later\n\ntext\n";
    fs.writeFileSync(agents, head + tail, "utf8");
    save("## Fix\n```\nrun it");
    expect(fs.readFileSync(agents, "utf8")).toBe(`${head}### No database\n\n\\## Fix\n\`\`\`\nrun it\n\`\`\`\n\n${tail}`);
  });

  it("ignores commented headings and ends the section at an indented one", () => {
    const { agents, save } = setup();
    const template = "# Rules\n\n<!--\n## Repeated problems\n## Example\n-->\n\n";
    const head = `${template}  ## Repeated problems\n\n<!-- template\n## Example\n-->\n\n`;
    const tail = "   ## Later\n\ntext\n";
    fs.writeFileSync(agents, head + tail, "utf8");
    save("x");
    expect(fs.readFileSync(agents, "utf8")).toBe(`${head}### No database\n\nx\n\n${tail}`);
  });

  it("leaves an AGENTS.md that ends inside a comment", () => {
    const { agents, save } = setup();
    fs.writeFileSync(agents, "# Rules\n\n<!-- draft\n", "utf8");
    expect(() => save()).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(fs.readFileSync(agents, "utf8")).toBe("# Rules\n\n<!-- draft\n");
  });

  it.skipIf(process.platform === "win32")("never leaves a readable copy of a restricted AGENTS.md", () => {
    const { agents, save } = setup();
    fs.writeFileSync(agents, "private\n", { mode: 0o600 });
    const chmod = fs.chmodSync;
    let early = 0;
    const spy = vi.spyOn(fs, "chmodSync").mockImplementation((file, mode) => {
      early = fs.statSync(file).mode & 0o777;
      chmod(file, mode);
    });
    try {
      save();
    } finally {
      spy.mockRestore();
    }
    expect(early).toBe(0o600);
    expect(fs.statSync(agents).mode & 0o777).toBe(0o600);
  });

  it("keeps CRLF line endings", () => {
    const { agents, save } = setup();
    fs.writeFileSync(agents, "# Rules\r\n\r\n## Repeated problems\r\n\r\n## Later\r\n", "utf8");
    save("one\ntwo");
    expect(fs.readFileSync(agents, "utf8")).toBe(
      "# Rules\r\n\r\n## Repeated problems\r\n\r\n### No database\r\n\r\none\r\ntwo\r\n\r\n## Later\r\n");
  });

  it("refuses a linked AGENTS.md", () => {
    const { dir, agents, save, playbooks, workspace } = setup();
    // A junction: unlike a file link, Windows lets any account make one.
    const target = path.join(dir, "other");
    fs.mkdirSync(target);
    const real = path.join(target, "other.md");
    fs.writeFileSync(real, "mine\n", "utf8");
    fs.symlinkSync(target, agents, "junction");
    expect(() => save()).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(fs.readFileSync(real, "utf8")).toBe("mine\n");
    expect(playbooks.list(workspace.id)).toHaveLength(1);
  });

  it("leaves an AGENTS.md that is not UTF-8 untouched", () => {
    const { agents, save } = setup();
    const latin = Buffer.from([0x54, 0xfc, 0x72, 0x6b, 0x0a]);
    fs.writeFileSync(agents, latin);
    expect(() => save()).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(fs.readFileSync(agents)).toEqual(latin);
  });

  it("masks a secret in what it saves", () => {
    const { agents, save } = setup();
    const token = `ghp_${"a1B2".repeat(9)}`;
    save(`use ${token}`);
    expect(fs.readFileSync(agents, "utf8")).not.toContain(token);
  });

  it("escapes a comment opening in a note", () => {
    const { agents, save } = setup();
    save("see <!-- this");
    expect(fs.readFileSync(agents, "utf8")).toContain("see \\<!-- this\n");
  });

  it("does not take a line with a backtick after the marks for a fence", () => {
    const { agents, save } = setup();
    const head = "## Repeated problems\n\n``` not `a fence\n\n";
    fs.writeFileSync(agents, `${head}## Later\n`, "utf8");
    save("```a`\n# x");
    expect(fs.readFileSync(agents, "utf8")).toBe(`${head}### No database\n\n\`\`\`a\`\n\\# x\n\n## Later\n`);
  });

  it.each(["===", "---"])("ends the section at a heading underlined with %s", (line) => {
    const { agents, save } = setup();
    const head = "## Repeated problems\n\n- item\n---\n\n";
    const tail = `Later\nstill the title\n${line}\n\ntext\n`;
    fs.writeFileSync(agents, head + tail, "utf8");
    save("x");
    expect(fs.readFileSync(agents, "utf8")).toBe(`${head}### No database\n\nx\n\n${tail}`);
  });

  it("does not let a note underline its own heading", () => {
    const { agents, save } = setup();
    save("Title\n---\nmore\n===");
    expect(fs.readFileSync(agents, "utf8")).toContain("Title\n\\---\nmore\n\\===\n");
  });

  it("does not come back after dismiss", () => {
    const { playbooks, workspace, task, repeat } = setup();
    repeat();
    playbooks.dismiss(workspace.id, playbooks.list(workspace.id)[0]!.signature);
    playbooks.record(task(), [failed("Error: no database")]);
    expect(playbooks.list(workspace.id)).toEqual([]);
  });
});
