import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { AdapterContract } from "@acp/shared";
import { getAdapter } from "./index.js";

const claude = getAdapter("claude-code");
const agy = getAdapter("antigravity-cli");
const command = 'node -e "console.log(1)"';
const permissionReason = "Not allowed in this permission mode";
const guardReason = "Blocked by Quiver: command accesses a protected secret file.";

function replay(adapter: AdapterContract, fixture: string) {
  return fs.readFileSync(new URL(`../fixtures/${fixture}`, import.meta.url), "utf8")
    .trim().split(/\r?\n/).map((line) => adapter.parseLine(line, "stdout"));
}

describe("Claude permission denials", () => {
  it("replays a refused command without changing the successful result", () => {
    const [call, toolResult, result] = replay(claude, "claude-denied.jsonl");
    expect(call?.type).toBe("run.tool");
    expect(toolResult?.denied).toBeUndefined();
    expect(result).toMatchObject({
      type: "run.output", summary: "completed", highSignal: true,
      denied: [{ target: command, reason: permissionReason }]
    });
  });

  it("reports each result denial and falls back to a file path or tool name", () => {
    const result = claude.parseLine(JSON.stringify({
      type: "result", is_error: true, result: "Stopped",
      permission_denials: [
        { tool_name: "Bash", tool_input: { command, file_path: "README.md" } },
        { tool_name: "Read", tool_input: { command: "", file_path: "README.md" } },
        { tool_name: "Glob" }
      ]
    }), "stdout");
    expect(result).toMatchObject({
      type: "run.error", summary: "Stopped", highSignal: true,
      denied: [command, "README.md", "Glob"].map((target) => ({ target, reason: permissionReason }))
    });
  });

  it("keeps each blocked tool ID in a batch of hook results", () => {
    const result = claude.parseLine(JSON.stringify({
      type: "user", message: { content: ["first", "second"].map((tool_use_id) => ({
        type: "tool_result", tool_use_id, is_error: true, content: guardReason
      })) }
    }), "stdout");
    expect(result.denied).toEqual([
      { target: "", toolUseId: "first", reason: guardReason },
      { target: "", toolUseId: "second", reason: guardReason }
    ]);
  });

  it.each([
    { format: "string content", content: `Hook output\n${guardReason}\nMore output`, reason: guardReason },
    { format: "text blocks", content: [{ type: "text", text: `Hook output: ${guardReason}\nMore output` }], reason: `Hook output: ${guardReason}` }
  ])("reports Quiver guard errors in $format", ({ content, reason }) => {
    const result = claude.parseLine(JSON.stringify({
      type: "user", message: { content: [{ type: "tool_result", is_error: true, content }] }
    }), "stdout");
    expect(result).toMatchObject({
      type: "run.output", summary: "user", highSignal: true,
      denied: [{ target: "", reason }]
    });
  });

  it.each([
    { is_error: true, content: 'Exit code 1\nnpm error Missing script: "test"' },
    { is_error: false, content: guardReason }
  ])("leaves non-denials unmarked in $content", (block) => {
    const result = claude.parseLine(JSON.stringify({
      type: "user", message: { content: [{ type: "tool_result", ...block }] }
    }), "stdout");
    expect(result.denied).toBeUndefined();
    expect(result.highSignal).toBe(false);
  });
});

describe("Antigravity permission denials", () => {
  it("replays a refused tool step and preserves the headless permission error", () => {
    const [call, toolResult, result] = replay(agy, "agy-denied.jsonl");
    expect(call?.type).toBe("run.tool");
    expect(toolResult).toMatchObject({
      type: "run.error", highSignal: true,
      summary: expect.stringContaining("permission check failed"),
      denied: [{ target: command, reason: permissionReason }]
    });
    expect(result).toMatchObject({
      type: "run.error", summary: "Headless permission denied: command", highSignal: true,
      denied: [{ target: "command", reason: permissionReason }]
    });
  });

  it("reports each denied action even when the result has a response", () => {
    const result = agy.parseLine(JSON.stringify({
      event: "result", result: {
        status: "SUCCESS", response: "Done",
        denied_actions: [{ action: "mcp", display_name: "McpTool" }, { display_name: "Read" }, {}]
      }
    }), "stdout");
    expect(result).toMatchObject({
      type: "run.output", summary: "Done", highSignal: true,
      denied: ["mcp", "Read", "tool"].map((target) => ({ target, reason: permissionReason }))
    });
  });

  it.each([
    { parameters: { file_path: "README.md" }, target: "README.md" },
    { parameters: {}, target: "read_file" }
  ])("uses $target when a denied tool step has no command", ({ parameters, target }) => {
    const result = agy.parseLine(JSON.stringify({
      event: "step_update", step_update: {
        state: "ERROR", step_type: "tool", tool_name: "read_file",
        tool_info: { parameters, error: { message: "permission check failed for read_file" } }
      }
    }), "stdout");
    expect(result.denied).toEqual([{ target, reason: permissionReason }]);
  });

  it("leaves an ordinary command error unmarked", () => {
    const result = agy.parseLine(JSON.stringify({
      event: "step_update", step_update: {
        state: "ERROR", step_type: "tool", tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "npm test" }, error: { message: 'Exit code 1\nnpm error Missing script: "test"' } }
      }
    }), "stdout");
    expect(result.type).toBe("run.error");
    expect(result.denied).toBeUndefined();
  });
});
