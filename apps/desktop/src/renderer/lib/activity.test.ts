import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Event, TaskRun } from "@acp/shared";
import { activityRows, groupRows, type ActivityKind, type ActivityRow } from "./activity";
import type { LogLine } from "./log-merge";

const runs = [{ id: "r1", membershipId: "codex-primary", provider: "codex-cli", handoffFromRunId: null }] as unknown as TaskRun[];
const lines = (...texts: string[]): LogLine[] => texts.map((line, offset) => ({ offset, stream: "stdout", line }));
const rows = (...texts: string[]) => activityRows(runs, { r1: lines(...texts) }, []);
const fixture = (name: string) => readFileSync(new URL(`../../../../../packages/adapters/fixtures/${name}-success.jsonl`, import.meta.url), "utf8").trim().split("\n");
const brief = (texts: string[]) => rows(...texts).map((row) => row.text);

describe("groupRows", () => {
  const r = (id: string, kind: ActivityKind, text = id, ok: boolean | null = null): ActivityRow => ({ id, kind, text, ok, detail: "" });
  it("folds steps and the small talk between them, keeps the answer", () => {
    const out = groupRows([r("1", "read"), r("2", "message", "Now let me look."), r("3", "read"), r("4", "command"), r("5", "message", "Done.")], false);
    expect(out.map((item) => item.id)).toEqual(["1", "5"]);
    expect(out[0]).toMatchObject({ kind: "group", label: "Read 2 files, ran 1 command" });
  });
  it("keeps two successful commands separated by a brief message visible", () => {
    const input = [r("1", "command", "Ran pnpm typecheck", true), r("2", "message", "Now for the tests."), r("3", "command", "Ran pnpm test", true)];
    expect(groupRows(input, false)).toEqual(input);
  });
  it.each([["edit", null], ["command", false], ["error", false]] as const)("never hides %s (%s)", (kind, ok) => {
    const out = groupRows([r("1", "read"), r("2", "read"), r("x", kind, "x", ok), r("3", "read")], false);
    expect(out.some((item) => item.id === "x")).toBe(true);
  });
  it("keeps the live tail visible and the group id stable", () => {
    const steps = [r("1", "tool"), r("2", "read"), r("3", "command"), r("4", "tool")];
    expect(groupRows(steps.slice(0, 3), true)).toEqual(steps.slice(0, 3));
    expect(groupRows(steps, true)).toMatchObject([{ id: "1", kind: "group", rows: steps.slice(0, 3) }, steps[3]]);
    expect(groupRows(steps, false)).toMatchObject([{ id: "1", kind: "group", rows: steps }]);
  });
  it("keeps long and multi-paragraph messages visible", () => {
    for (const text of ["x".repeat(201), "One\r\n\r\nTwo"]) {
      const input = [r("1", "read"), r("2", "message", text), r("3", "tool")];
      expect(groupRows(input, false)).toEqual(input);
    }
  });
});

describe("activityRows", () => {
  it("reads the three CLIs' own output", () => {
    expect(brief(fixture("codex"))).toEqual(["Used exec", "Updated README.md with phase 1a note."]);
    expect(brief(fixture("claude"))).toEqual(["Used Edit", "Edited target file.", "All checks passed."]);
    expect(brief(fixture("agy"))).toEqual(["Ran pnpm test", "Updated README.md", "Updated README.md and tests passed."]);
  });

  it("does not repeat a closing answer that says nothing new", () => {
    const said = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } });
    expect(brief([said, JSON.stringify({ type: "result", result: "Done." })])).toEqual(["Done."]);
  });

  it("names a command and whether it passed", () => {
    const [row] = rows(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "pnpm test", exit_code: 0, aggregated_output: "PASS" } }));
    expect(row).toMatchObject({ kind: "command", text: "Ran pnpm test", ok: true, detail: "PASS" });
  });

  it("shows Codex's warnings as warnings and keeps its errors as failures", () => {
    const item = (extra: object) => JSON.stringify({ type: "item.completed", item: { type: "error", message: "multi_agent is deprecated", ...extra } });
    expect(rows(item({ severity: "warning" }))).toMatchObject([{ kind: "other", text: "Warning: multi_agent is deprecated", ok: null, detail: "multi_agent is deprecated" }]);
    for (const failed of [item({}), item({ severity: "error" })]) expect(rows(failed)).toMatchObject([{ kind: "error", ok: false }]);
    expect(rows(JSON.stringify({ type: "turn.failed", error: { message: "usage limit" } }))).toMatchObject([{ kind: "error", text: "usage limit", ok: false }]);
  });

  it("names the edited file and marks a failed tool from its result", () => {
    const use = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/auth.ts" } }] } });
    const result = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "not found" }] } });
    expect(rows(use, result)).toMatchObject([{ kind: "edit", text: "Edited src/auth.ts", ok: false, detail: "not found" }]);
  });

  it("keeps lines it cannot read as output, without throwing", () => {
    expect(rows("{broken", "noise")).toMatchObject([{ kind: "other", text: "Output", detail: "{broken\nnoise" }]);
  });

  it("shows handoffs and your notes from the events", () => {
    const event = (type: string, payload: Record<string, unknown>) => ({ id: 1, runId: "r1", type, payload }) as unknown as Event;
    const out = activityRows(runs, {}, [
      event("run.handoff", { fromMembershipId: "a", toMembershipId: "b" }),
      { ...event("run.steered", { summary: "use pnpm" }), id: 2 }
    ]);
    expect(out.map((row) => [row.kind, row.text])).toEqual([["handoff", "a hit its usage limit. b is continuing the task."], ["guide", 'Steered: "use pnpm"']]);
  });

  it("shows notes sent before a task had a run ahead of run activity", () => {
    const event: Event = {
      id: 1, taskId: "task-1", runId: null, type: "run.steered", payload: { summary: "use pnpm" },
      createdAt: "2026-01-01T00:00:00Z", logOffset: null
    };
    const said = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Working on it." } });
    expect(activityRows([], {}, [event]).map(({ text }) => text)).toEqual(['Steered: "use pnpm"']);
    expect(activityRows(runs, { r1: lines(said) }, [event]).map(({ text }) => text))
      .toEqual(['Steered: "use pnpm"', "Working on it."]);
  });

  it("shows added and used skills in the activity list", () => {
    const event = (id: number, type: string, name: string) => ({ id, runId: "r1", type, payload: { name } }) as unknown as Event;
    const said = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } });
    const out = activityRows(runs, { r1: lines(said) }, [event(1, "skill.selected", "bug-fix"), event(2, "skill.used", "bug-fix")]);
    expect(out.map((row) => row.text)).toEqual(["Added skill: bug-fix", "Done.", "Used skill: bug-fix"]);
  });

  it("shows a refused command as an error", () => {
    const event: Event = {
      id: 1, runId: "r1", taskId: "task-1", type: "run.denied", logOffset: null, createdAt: "2026-01-01T00:00:00Z",
      payload: { summary: "git push: Permission refused" }
    };
    expect(activityRows(runs, {}, [event])).toMatchObject([
      { kind: "error", text: "Blocked: git push: Permission refused", ok: false }
    ]);
  });

  it("keeps the short final answer visible when a skill-use notice follows it", () => {
    const checks = ["pnpm typecheck", "pnpm test", "pnpm build"].map((command) =>
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, exit_code: 0 } }));
    const answer = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "All checks passed." } });
    const used: Event = {
      id: 2, runId: "r1", taskId: "task-1", type: "skill.used", logOffset: null, createdAt: "2026-01-01T00:00:00Z",
      payload: { name: "bug-fix" }
    };
    const activity = activityRows(runs, { r1: lines(...checks, answer) }, [used]);
    expect(groupRows(activity, false)).toMatchObject([
      { kind: "group", label: "Ran 3 commands" },
      { kind: "message", text: "All checks passed." },
      { text: "Used skill: bug-fix" }
    ]);
  });

  it("shows one quota switch with the actual account names and model", () => {
    const event: Event = {
      id: 2, runId: "r1", taskId: "task-1", type: "run.handoff", logOffset: null, createdAt: "2026-01-01T00:00:00Z",
      payload: { reason: "rate_limit", fromMembershipId: "old", toMembershipId: "next", toModel: "claude-sonnet-5-6" }
    };
    const partial = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Interrupted reply" } });
    const out = activityRows(runs, { r1: lines(partial) }, [event], { old: "Codex Primary", next: "Claude Primary" });
    expect(out.map(({ text }) => text)).toEqual(["Codex Primary reached its limit. Claude Primary is continuing with Claude Sonnet 5.6."]);
  });

  it("keeps the paused run's work in the feed and clears its partial reply", () => {
    const partial = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Interrupted reply" } });
    const edit = JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "README.md" }] } });
    const out = activityRows(runs, { r1: lines(edit, partial) }, [], {}, "r1");
    expect(out.map(({ text }) => text)).toEqual(["Edited README.md"]);
  });

  it("parses only what is new and keeps a late backfill in order", () => {
    const message = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    const first = { offset: 5, stream: "stdout", line: message("second") };
    activityRows(runs, { r1: [first] }, []);
    const parse = vi.spyOn(JSON, "parse");
    const out = activityRows(runs, { r1: [{ offset: 0, stream: "stdout", line: message("first") }, first] }, []);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(out.map((row) => row.text)).toEqual(["first", "second"]);
    parse.mockRestore();
  });

  // Compares equal amounts of work on the same machine, because a fixed time limit fails on a busy runner:
  // 40,000 lines read as one log, or as 16 logs of 2,500. Linear code takes about as long either way (a ratio of
  // 1 to 2, from memory effects); quadratic code takes about 16 times as long for the one log. 4 is between them.
  // Both sides last equally long, so other load slows both, and the fastest of 5 alternating runs drops pauses.
  it("takes time in proportion to the number of lines", () => {
    const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "x" } });
    const time = (logs: number, count: number) => {
      // New entries each time, so nothing is cached.
      const many = Array.from({ length: logs }, () => lines(...Array<string>(count).fill(line)));
      const started = performance.now();
      for (const log of many) activityRows(runs, { r1: log }, []);
      return performance.now() - started;
    };
    time(1, 40_000); // warm up
    let split = Infinity;
    let whole = Infinity;
    for (let round = 0; round < 5; round++) {
      split = Math.min(split, time(16, 2_500));
      whole = Math.min(whole, time(1, 40_000));
    }
    expect(whole / split).toBeLessThan(4);
  }, 60_000);
});
