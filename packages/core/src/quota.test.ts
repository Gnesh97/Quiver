import { describe, expect, it } from "vitest";
import type { ProviderState, QuotaWindow } from "@acp/shared";
import { orderByQuota, quotaSignals, usedRatio } from "./quota.js";

const now = Date.parse("2026-12-25T12:00:00.000Z");
const iso = (offsetSec: number) => new Date(now + offsetSec * 1000).toISOString();

const state = (overrides: Partial<ProviderState> = {}): ProviderState => ({
  membershipId: "m1", adapter: "codex-cli", label: "m1", priority: 1, enabled: true, healthStatus: "healthy",
  activeRuns: 0, concurrencyLimit: 1, windowCount: 0, windowLimit: 10, windowStartedAt: null, cooldownUntil: null,
  lastError: null, lastHealthCheckAt: null, manualResetAt: null, quota: [], ...overrides
});

const window = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  window: "five_hour", usedRatio: null, resetsAt: iso(3600), status: "ok", observedAt: iso(-60), ...overrides
});

const used = (windows: QuotaWindow[], overrides: Partial<ProviderState> = {}) =>
  usedRatio(state(overrides), windows, 18000, now, 0.85);

const accounts = [{ id: "a", priority: 1 }, { id: "b", priority: 2 }, { id: "c", priority: 3 }];
const order = (
  ratios: Record<string, number>,
  opts: { weight?: "routine" | "heavy"; top?: string[]; candidates?: typeof accounts } = {}
) =>
  orderByQuota(opts.candidates ?? accounts, (id) => ratios[id] ?? 0, {
    weight: opts.weight ?? "routine", criticalRatio: 0.85, minHeadroomGain: 0.2,
    hasTopModel: (id) => opts.top?.includes(id) ?? false
  }).map((account) => account.id);

describe("usedRatio", () => {
  it("is zero without any data", () => {
    expect(used([])).toBe(0);
  });

  it("takes the fullest of the known windows", () => {
    expect(used([window({ usedRatio: 0.4 }), window({ window: "weekly", usedRatio: 0.7 })])).toBe(0.7);
  });

  it("falls back to the counted window", () => {
    expect(used([], { windowCount: 4, windowStartedAt: iso(-60) })).toBe(0.4);
    expect(used([], { windowCount: 4, windowStartedAt: iso(-18000) })).toBe(0);
  });

  it("does not read a window without a ratio as empty", () => {
    expect(used([window()], { windowCount: 4, windowStartedAt: iso(-60) })).toBe(0.4);
  });

  it("keeps the counted runs when the CLI reports less", () => {
    expect(used([window({ usedRatio: 0.1 })], { windowCount: 9, windowStartedAt: iso(-60) })).toBe(0.9);
  });

  it("treats a warning without a ratio as near the limit", () => {
    expect(used([window({ status: "warning" })])).toBe(0.85);
    expect(used([window({ status: "exhausted", usedRatio: 0.3 })])).toBe(1);
  });

  it("forgets a full window after its reset", () => {
    expect(used([window({ status: "exhausted", resetsAt: iso(0) })])).toBe(0);
    // Without a reset time the record lasts one window from when it was seen.
    expect(used([window({ status: "exhausted", resetsAt: null, observedAt: iso(-17999) })])).toBe(1);
    expect(used([window({ status: "exhausted", resetsAt: null, observedAt: iso(-18000) })])).toBe(0);
    expect(used([window({ window: "weekly", usedRatio: 0.5, resetsAt: null, observedAt: iso(-6 * 86400) })])).toBe(0.5);
    expect(used([window({ window: "weekly", usedRatio: 0.5, resetsAt: null, observedAt: iso(-7 * 86400) })])).toBe(0);
  });
});

describe("orderByQuota", () => {
  it("keeps the priority order while accounts are similar", () => {
    expect(order({ a: 0.3, b: 0.2, c: 0.15 })).toEqual(["a", "b", "c"]);
    expect(order({}, { candidates: [accounts[2]!, accounts[0]!, accounts[1]!] })).toEqual(["a", "b", "c"]);
  });

  it("moves routine work to the emptier account", () => {
    expect(order({ a: 0.5, b: 0.3, c: 0.1 })).toEqual(["c", "a", "b"]);
    // Exactly the minimum gain counts.
    expect(order({ a: 0.5, b: 0.3, c: 0.4 })).toEqual(["b", "a", "c"]);
  });

  it("skips an account near its limit", () => {
    expect(order({ a: 0.9, b: 0.8, c: 0.8 })).toEqual(["b", "c", "a"]);
  });

  it("puts an account exactly at the threshold behind the others", () => {
    expect(order({ a: 0.85, b: 0.84, c: 0.84 })).toEqual(["b", "c", "a"]);
  });

  it("still returns every account when all are near the limit", () => {
    expect(order({ a: 1, b: 0.9, c: 0.95 })).toEqual(["b", "c", "a"]);
  });

  it("keeps heavy work on an account with a top model", () => {
    expect(order({ a: 0.1, b: 0.6, c: 0.5 }, { weight: "heavy", top: ["b", "c"] })).toEqual(["b", "c", "a"]);
    expect(order({ b: 0.6, c: 0.3 }, { weight: "heavy", top: ["b", "c"] })).toEqual(["c", "b", "a"]);
    expect(order({ b: 0.9 }, { weight: "heavy", top: ["b"] })).toEqual(["a", "c", "b"]);
  });
});

describe("quotaSignals", () => {
  const policy = { criticalRatio: 0.85, windowDurationSec: 18000 };
  it("warns at 51 of 60, expires at reset", () => {
    const signals = (windowCount: number, start = -60) =>
      quotaSignals(state({ windowLimit: 60, windowStartedAt: iso(start), windowCount }), [], policy, now);
    expect(signals(50)).toEqual([]);
    expect(signals(51)).toEqual([{ accountId: "m1", window: "local", endsAt: iso(17940), status: "warning", source: "counter" }]);
    expect(signals(60)[0]?.status).toBe("exhausted");
    expect(signals(60, -18000)).toEqual([]);
  });

  it("honors warning without a ratio and keeps concurrent windows separate", () => {
    const warnings = [window({ status: "warning", resetsAt: null }), window({ window: "weekly", usedRatio: 1, resetsAt: null })];
    const signals = quotaSignals(state(), warnings, policy, now);
    expect(signals).toEqual([
      { accountId: "m1", window: "five_hour", endsAt: iso(17940), source: "cli", status: "warning" },
      { accountId: "m1", window: "weekly", endsAt: iso(604740), source: "cli", status: "exhausted" }
    ]);
    const repeated = [{ ...warnings[0]!, observedAt: iso(0) }];
    expect(quotaSignals(state(), repeated, policy, now, signals)).toEqual(signals.slice(0, 1));
  });

  it("ignores expired evidence and honors explicit signals even with a low ratio", () => {
    expect(quotaSignals(state(), [window({ status: "exhausted", resetsAt: iso(0) })], policy, now)).toEqual([]);
    for (const status of ["warning", "exhausted"] as const) {
      expect(quotaSignals(state(), [window({ status, usedRatio: 0.01 })], policy, now)[0]?.status).toBe(status);
    }
  });
});
