import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "@acp/core";
import { registerInspectTools } from "./inspect-tools.js";

vi.mock("@acp/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@acp/core")>();
  return { ...core, runProcess: vi.fn(core.runProcess) };
});

const SECRET = "sk-1234567890abcdef123456";
let dir: string;
let root: string;
let client: Client;
let server: McpServer;
const requireAttempt = vi.fn();

function write(file: string, contents: string | Buffer) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args });
  const content = response.content as { text: string }[];
  return { isError: response.isError ?? false, text: content[0]!.text };
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-inspect-"));
  root = path.join(dir, "workspace");
  fs.mkdirSync(root);
  requireAttempt.mockReset();
  vi.mocked(runProcess).mockClear();
  server = new McpServer({ name: "inspect-test", version: "1.0.0" });
  registerInspectTools(server, () => root, path.join(root, "daemon"), requireAttempt);
  client = new Client({ name: "inspect-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Lead repository inspection", () => {
  it("lists workspace files and excludes caller-denied, env target, and private paths", async () => {
    write("src/main.ts", "main");
    write("src/hidden/private.ts", "private");
    write("src/runtime.conf", "private");
    write(".env", "private");
    write("node_modules/dep/index.js", "private");
    write(".git/config", "private");
    write("daemon/runs/guard.json", "private");
    write(".acp.yaml", "version: 1\nenv:\n  target: src/runtime.conf\n  denyPaths: [src/hidden]\n");
    expect(await call("repo_list_files", { dir: "src" })).toEqual({ isError: false, text: "src/main.ts" });
    expect((await call("repo_list_files")).text.split("\n").sort()).toEqual([".acp.yaml", "src/main.ts"]);
    expect((await call("repo_list_files", { limit: 1 })).text.split("\n")).toHaveLength(1);
    expect((await call("repo_list_files", { dir: "src/.." })).isError).toBe(true);
    for (const file of [".env", "src/runtime.conf", "src/hidden/private.ts", "../other.txt"]) {
      expect((await call("repo_read_file", { path: file })).isError).toBe(true);
    }
  });

  it("reads line ranges and scrubs email, tokens, and private key fragments before the UTF-8 cap", async () => {
    write("readme.txt", `first\ncontact user@example.com ${SECRET}\nlast`);
    expect(await call("repo_read_file", { path: "readme.txt", startLine: 2, endLine: 2 })).toEqual({
      isError: false, text: "contact [REDACTED_EMAIL] [REDACTED_SECRET]"
    });
    write("key.txt", "-----BEGIN PRIVATE KEY-----\nkey body\n-----END PRIVATE KEY-----\nnext line");
    expect((await call("repo_read_file", { path: "key.txt", startLine: 2 })).text).toBe("\n\nnext line");
    write("long.txt", `${SECRET}\n${"€".repeat(20_000)}`);
    const large = await call("repo_read_file", { path: "long.txt" });
    expect(large.isError).toBe(false);
    expect(large.text).toMatch(/^\[REDACTED_SECRET\]\n€+$/);
    expect(Buffer.byteLength(large.text)).toBeGreaterThan(32_764);
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(32_768);
    write("binary.dat", Buffer.from([97, 0, 98]));
    expect(await call("repo_read_file", { path: "binary.dat" })).toMatchObject({ isError: true, text: expect.stringMatching(/binary/i) });
  });

  it("rejects junction or symlink paths that lead outside the workspace", async () => {
    const target = path.join(dir, "outside");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "outside.txt"), "unique-outside-value");
    fs.symlinkSync(target, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    expect((await call("repo_list_files")).text).not.toContain("link");
    expect((await call("repo_list_files", { dir: "link" })).isError).toBe(true);
    expect((await call("repo_read_file", { path: "link/outside.txt" })).isError).toBe(true);
    const search = await call("repo_search", { query: "unique-outside-value" });
    expect(JSON.parse(search.text)).toEqual({ matches: [], truncated: false });
    expect((await call("repo_git_diff", { path: "link/outside.txt" })).isError).toBe(true);
    fs.symlinkSync(dir, path.join(root, "parent"), process.platform === "win32" ? "junction" : "dir");
    write("inside.txt", "inside the workspace");
    expect((await call("repo_read_file", { path: "parent/workspace/inside.txt" })).isError).toBe(true);
  });

  it("checks both the caller's path and the real path of a link inside the workspace", async () => {
    write("src/main.txt", "main");
    write("src/runtime.conf", "private");
    write(".acp.yaml", "version: 1\nenv:\n  target: src/runtime.conf\n");
    fs.symlinkSync(path.join(root, "src"), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
    expect(await call("repo_read_file", { path: "alias/main.txt" })).toEqual({ isError: false, text: "main" });
    expect((await call("repo_read_file", { path: "alias/runtime.conf" })).isError).toBe(true);
    expect((await call("repo_list_files", { dir: "alias" })).text).toBe("alias/main.txt");
  });

  it("does not match hidden values or substrings of secrets", async () => {
    write("visible.txt", `secret ${SECRET} and user@example.com`);
    for (const query of [SECRET, "1234567890", "user@example.com", "example.com", "Secret"]) {
      const { text } = await call("repo_search", { query });
      expect(JSON.parse(text)).toEqual({ matches: [], truncated: false });
    }
  });

  it("reports a match beyond the 256 KiB preview", async () => {
    write("big.txt", "x".repeat(256 * 1024) + "\nlate match");
    const { text } = await call("repo_search", { query: "late match" });
    expect(JSON.parse(text)).toEqual({
      matches: [], truncated: true,
      notice: "Partial search: one or more matching files exceeded the 256 KiB preview limit."
    });
  });

  it("does not reveal whether a hidden query matched through the partial-scan flag", async () => {
    write("large.txt", `${SECRET}\n` + "x".repeat(256 * 1024));
    const secret = await call("repo_search", { query: SECRET });
    const missing = await call("repo_search", { query: "missing" });
    expect(secret).toEqual(missing);
  });

  it("searches literal text with a glob and caps the scrubbed results", async () => {
    write("src/visible.ts", `line one\nneedle.* ${SECRET}`);
    write("src/visible.md", "needle.* prose");
    write("src/different.ts", "needle more");
    write("src/.env", "needle.* dotenv");
    write("runtime.conf", "needle.* runtime");
    write(".acp.yaml", "version: 1\nenv:\n  target: runtime.conf\n");
    const scoped = await call("repo_search", { query: "needle.*", glob: "*.ts" });
    expect(JSON.parse(scoped.text).matches).toEqual(["src/visible.ts:2:needle.* [REDACTED_SECRET]"]);
    const everything = (await call("repo_search", { query: "needle.*" })).text;
    expect(everything).toContain("src/visible.md");
    expect(everything).not.toMatch(/dotenv|runtime|different/);
    write("big.txt", "needle.* " + "x".repeat(50_000));
    const large = await call("repo_search", { query: "needle.*", glob: "big.txt" });
    expect(large.isError).toBe(false);
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(32_768);
    expect(JSON.parse(large.text)).toMatchObject({
      truncated: false, limited: true, matches: [expect.stringContaining("big.txt:1:needle.*")]
    });
  });

  it("inspects Git status, history, and unstaged changes without exposing denied files", async () => {
    git("init", "-q");
    write("main.txt", "before\n");
    write(".env", "old value\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "Initial " + SECRET);
    write("main.txt", `after ${SECRET}\n`);
    write(".env", "hidden change\n");
    write("user@example.com.txt", "untracked");
    const status = await call("repo_git_status");
    expect(status.isError).toBe(false);
    expect(status.text).toContain(" M main.txt");
    expect(status.text).toContain("?? [REDACTED_EMAIL]");
    expect(status.text).not.toContain(".env");
    git("config", "log.showSignature", "true");
    expect((await call("repo_git_log", { limit: 1 })).text).toMatch(/Initial \[REDACTED_SECRET\]/);
    for (const args of [{}, { path: "main.txt" }]) {
      const diff = await call("repo_git_diff", args);
      expect(diff.isError).toBe(false);
      expect(diff.text).toContain("diff --git a/main.txt b/main.txt");
      expect(diff.text).toContain("+after [REDACTED_SECRET]");
      expect(diff.text).not.toMatch(/\.env|hidden change/);
    }
    const gitArgs = vi.mocked(runProcess).mock.calls.map(([, args]) => args);
    for (const args of gitArgs) {
      expect(args).toEqual(expect.arrayContaining([
        "core.fsmonitor=false", "core.pager=cat", "core.quotePath=false", "diff.suppressBlankEmpty=false",
        "log.showSignature=false", "diff.external="
      ]));
      if (args.includes("log")) expect(args).toContain("--no-show-signature");
      if (args.includes("diff")) expect(args).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv", "--no-color"]));
    }
    expect((await call("repo_git_diff", { path: ".env" })).isError).toBe(true);
    expect((await call("repo_git_diff", { path: "../main.txt" })).isError).toBe(true);
    write("main.txt", "updated " + "x".repeat(50_000));
    expect(Buffer.byteLength((await call("repo_git_diff")).text)).toBe(32_768);
  });

  it("requires a current attempt for all six tools", async () => {
    requireAttempt.mockImplementation(() => { throw new Error("Expired attempt"); });
    for (const [tool, args] of [
      ["repo_list_files", {}], ["repo_read_file", { path: "file" }], ["repo_search", { query: "term" }],
      ["repo_git_status", {}], ["repo_git_log", {}], ["repo_git_diff", {}]
    ] as const) {
      expect(await call(tool, args)).toEqual({ isError: true, text: "Expired attempt" });
    }
  });
});
