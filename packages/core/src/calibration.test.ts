import type { RoutingFile } from "@acp/shared";
import { describe, expect, it } from "vitest";
import { quotaUnits, suggestRouting, type RunFact } from "./calibration.js";

const matrix: RoutingFile["matrix"] = [
  { maxScore: 3, tier: "fast", effort: "low" },
  { maxScore: 6, tier: "balanced", effort: "medium" },
  { maxScore: 8, tier: "balanced", effort: "high" },
  { maxScore: 10, tier: "frontier", effort: "high" }
];

/** `n` tasks of one score, tier and effort; the first `passed` of them passed at once. */
function runs(n: number, passed: number, patch: Partial<RunFact> = {}): RunFact[] {
  return Array.from({ length: n }, (_, i) => ({
    taskId: `t${i}`, adapter: "codex-cli", score: 5, tier: "balanced", effort: "medium",
    units: 10, passedFirstTime: i < passed, ...patch
  }));
}
const cheap = { tier: "fast", effort: "medium", units: 2 } as const;

describe("suggestRouting", () => {
  it("counts cached tokens cheap and output tokens dear", () => {
    expect(quotaUnits({ inputTokens: 1000, cachedInputTokens: 10_000, outputTokens: 200 })).toBe(3);
  });

  it("needs eight tasks before saying anything", () => {
    expect(suggestRouting(runs(7, 0), matrix)).toEqual([]);
  });

  it("steps up a band that often fails", () => {
    expect(suggestRouting(runs(8, 4), matrix)).toEqual([expect.objectContaining({
      maxScore: 6, from: { tier: "balanced", effort: "medium" }, to: { tier: "balanced", effort: "high" },
      samples: 8, firstPassRate: 0.5, unitsPerPass: 20
    })]);
  });

  it("prefers the cheaper pair with better E", () => {
    const [s] = suggestRouting([...runs(10, 8), ...runs(8, 6, cheap)], matrix);
    expect(s).toMatchObject({ maxScore: 6, to: { tier: "fast", effort: "medium" }, samples: 8, firstPassRate: 0.75 });
    expect(s!.unitsPerPass).toBeCloseTo(8 / 3);
    // Not one that would at once be stepped up again, and not across tools.
    expect(suggestRouting([...runs(10, 8), ...runs(8, 4, cheap)], matrix)).toEqual([]);
    expect(suggestRouting([...runs(10, 8), ...runs(8, 6, { ...cheap, adapter: "claude-code" })], matrix)).toEqual([]);
  });

  it("tries one step down a band that always passes", () => {
    const [s] = suggestRouting(runs(10, 9), matrix);
    expect(s).toMatchObject({ to: { tier: "fast", effort: "medium" }, firstPassRate: 0.9 });
    expect(s!.reason).toMatch(/\btry\b/i);
  });

  it("does not step down to a pair that already failed there", () => {
    expect(suggestRouting([...runs(10, 10), ...runs(8, 2, { tier: "fast", effort: "medium" })], matrix)).toEqual([]);
  });

  it("reads the matrix the way routing does: first match, last row for the rest", () => {
    const unsorted: RoutingFile["matrix"] = [
      { maxScore: 6, tier: "balanced", effort: "medium" },
      { maxScore: 3, tier: "fast", effort: "low" },
      { maxScore: 8, tier: "balanced", effort: "high" }
    ];
    // Scores 0-3 never reach the second row, and 9-10 fall to the last one.
    expect(suggestRouting(runs(8, 4, { score: 2 }), unsorted)).toEqual([expect.objectContaining({ maxScore: 6 })]);
    expect(suggestRouting(runs(8, 4, { score: 10, effort: "high" }), unsorted))
      .toEqual([expect.objectContaining({ maxScore: 8, to: { tier: "frontier", effort: "high" } })]);
    const short: RoutingFile["matrix"] = [{ maxScore: 3, tier: "fast", effort: "low" }, { maxScore: 6, tier: "balanced", effort: "medium" }];
    expect(suggestRouting(runs(8, 4, { score: 9 }), short)).toEqual([expect.objectContaining({ maxScore: 6 })]);
  });

  it("keeps the bands in order", () => {
    const flat: RoutingFile["matrix"] = [{ maxScore: 3, tier: "balanced", effort: "medium" }, { maxScore: 6, tier: "balanced", effort: "medium" }, { maxScore: 10, tier: "balanced", effort: "medium" }];
    // Down would fall below the band under it, up would pass the band above it.
    expect(suggestRouting(runs(8, 8), flat)).toEqual([]);
    expect(suggestRouting(runs(8, 0), flat)).toEqual([]);
  });

  it("never divides by zero when nothing passed", () => {
    const [s] = suggestRouting([...runs(8, 0), ...runs(8, 0, cheap)], matrix);
    expect(s).toMatchObject({ to: { tier: "balanced", effort: "high" }, firstPassRate: 0, unitsPerPass: null });
  });

  it("ignores runs without a token report when comparing cost", () => {
    expect(suggestRouting([...runs(10, 8), ...runs(8, 6, { ...cheap, units: 0 })], matrix)).toEqual([]);
  });

  it("needs eight runs with tokens on both sides", () => {
    expect(suggestRouting([...runs(7, 6), ...runs(3, 2, { units: 0 }), ...runs(8, 6, cheap)], matrix)).toEqual([]);
    expect(suggestRouting([...runs(10, 8), ...runs(7, 6, cheap), ...runs(2, 2, { ...cheap, units: 0 })], matrix)).toEqual([]);
  });
});
