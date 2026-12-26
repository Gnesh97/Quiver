import { describe, expect, it } from "vitest";
import { CodexCliAdapter, getAdapter } from "./index.js";

describe("codex effort", () => {
  it("says which effort a model will really run with", () => {
    const codex = getAdapter("codex-cli");
    expect(codex.effectiveEffort?.("gpt-6-luna", "max")).toBe("xhigh");
    expect(codex.effectiveEffort?.("gpt-6.2-sol", "max")).toBe("max");
    expect(codex.effectiveEffort?.(null, "max")).toBe("max");
  });
});

describe("CodexCliAdapter", () => {
  it("builds non-interactive codex exec JSONL command without shell interpolation", () => {
    const adapter = new CodexCliAdapter();
    const cmd = adapter.buildCommand({ cwd: "C:/wt/task_1", prompt: "--help && echo bad" });
    expect(cmd.command).toBe("codex");
    expect(cmd.args).toEqual([
      "exec",
      "--json",
      "--color",
      "never",
      "--sandbox",
      "workspace-write",
      "-C",
      "C:/wt/task_1",
      "--",
      "--help && echo bad"
    ]);
    expect(adapter.capabilities.supportsJsonStream).toBe(true);
  });

  it("parses JSONL events and safely falls back on plain text stderr/stdout", () => {
    const adapter = new CodexCliAdapter();

    const jsonEv = adapter.parseLine(
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done" } }),
      "stdout"
    );
    expect(jsonEv.type).toBe("run.output");
    expect(jsonEv.summary).toBe("Done");
    expect(jsonEv.highSignal).toBe(true);

    const rawEv = adapter.parseLine("noisy progress line", "stdout");
    expect(rawEv.type).toBe("run.output");
    expect(rawEv.highSignal).toBe(false);
    const errEv = adapter.parseLine("fatal: auth expired", "stderr");
    expect(errEv.type).toBe("run.error");
    expect(errEv.summary).toContain("auth expired");
    expect(errEv.highSignal).toBe(true);

    const jsonErr = adapter.parseLine(JSON.stringify({ type: "error", message: "Failed" }), "stdout");
    expect(jsonErr).toMatchObject({ type: "run.error", summary: "Failed", highSignal: true });

    const toolEv = adapter.parseLine(
      JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", name: "search" } }),
      "stdout"
    );
    expect(toolEv).toMatchObject({ type: "run.tool", summary: "search", highSignal: true });

    const noisyEv = adapter.parseLine(JSON.stringify({ type: "thread.started" }), "stdout");
    expect(noisyEv).toMatchObject({ type: "run.output", summary: "thread.started", highSignal: false });
  });

  it("builds resume command without -C, --sandbox, or --color", () => {
    const cmd = new CodexCliAdapter().buildResumeCommand({
      cwd: "C:/wt/task_1",
      sessionId: "sess-1",
      prompt: "--help && echo bad"
    });
    expect(cmd).toEqual({
      command: "codex",
      args: ["exec", "resume", "--json", "-c", 'sandbox_mode="workspace-write"', "sess-1", "--", "--help && echo bad"],
      cwd: "C:/wt/task_1"
    });
  });

  it("maps thread_id to externalSessionId", () => {
    const ev = new CodexCliAdapter().parseLine(JSON.stringify({ type: "thread.started", thread_id: "t-1" }), "stdout");
    expect(ev.externalSessionId).toBe("t-1");
  });

  it("resolves registered adapters and rejects unknown ids", () => {
    expect(getAdapter("codex-cli").id).toBe("codex-cli");
    expect(() => getAdapter("missing")).toThrow(/Unknown adapter/);
  });
});

it("preserves the legacy Auto command for a custom gpt-5.5 tier", () => {
  const adapter = getAdapter("codex-cli");
  const input = { cwd: "/repo", prompt: "hello", model: "gpt-5.5", effort: "max" as const };
  for (const cmd of [adapter.buildCommand(input), adapter.buildResumeCommand({ ...input, sessionId: "abc" })]) {
    expect(cmd.args).toContain('model_reasoning_effort="max"');
  }
});
