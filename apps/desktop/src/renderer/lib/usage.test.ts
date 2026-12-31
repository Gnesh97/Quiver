import { expect, it } from "vitest";
import { formatTokens, tokenTotal, usageSummary } from "./usage";

it.each([[999, "999"], [1000, "1.0k"], [12_400, "12.4k"], [1_200_000, "1.2M"]])("formats %i", (n, text) => {
  expect(formatTokens(n)).toBe(text);
});

it("never shows a silent run as zero", () => {
  const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const out = usageSummary({
    lead: { turns: 1, reportedTurns: 0, usage: zero },
    tasks: [{ taskId: "t", title: "Fix", runs: 1, reportedRuns: 0, usage: zero }],
  });
  expect(out.rows.map((row) => row.detail)).toEqual(["Not reported", "Not reported"]);
  expect(out.total).toBe(0);
});

it("says how many lead turns reported", () => {
  const usage = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 };
  const out = usageSummary({ lead: { turns: 3, reportedTurns: 1, usage }, tasks: [] });
  expect(out.rows[0]!.detail).toContain("1 of 3 turns reported");
});

it("counts cached tokens once", () => {
  expect(tokenTotal({ inputTokens: 60, cachedInputTokens: 40, outputTokens: 10 })).toBe(110);
});

it("lists lead usage first and totals reported tokens across tasks", () => {
  const usage = { inputTokens: 9_100, cachedInputTokens: 2_000, outputTokens: 1_300 };
  const out = usageSummary({
    lead: { turns: 1, reportedTurns: 1, usage },
    tasks: [{ taskId: "t", title: "Fix", runs: 2, reportedRuns: 1, usage }],
  });
  const detail = "12.4k tokens · 9.1k in, 2.0k cached, 1.3k out";
  expect(out.total).toBe(24_800);
  expect(out.rows).toEqual([
    { id: "lead", label: "Lead chat", detail },
    { id: "t", label: "Fix", detail: detail + " · 1 of 2 runs reported" },
  ]);
});

it("omits an absent lead", () => {
  expect(usageSummary({ lead: null, tasks: [] })).toEqual({ total: 0, rows: [] });
});
