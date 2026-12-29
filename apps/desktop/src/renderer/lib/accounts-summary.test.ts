import type { ProviderState } from "@acp/shared";
import { describe, expect, it } from "vitest";
import { accountQuotaRatio, effectiveWindowCount, nextQuotaExpiry, quotaTone, summarizeAccounts } from "./accounts-summary";

const observedAt = "2026-01-01T00:00:00Z";
const now = Date.parse(observedAt);

function account(patch: Partial<ProviderState> = {}): ProviderState {
  return {
    membershipId: "primary",
    adapter: "test",
    label: "Primary account",
    enabled: true,
    priority: 1,
    healthStatus: "healthy",
    activeRuns: 0,
    concurrencyLimit: 1,
    windowCount: 0,
    windowLimit: 10,
    windowStartedAt: null,
    cooldownUntil: null,
    lastError: null,
    lastHealthCheckAt: null,
    manualResetAt: null,
    quota: [],
    ...patch
  };
}

type LimitWindow = ProviderState["quota"][number];

function limit(patch: Partial<LimitWindow> = {}): LimitWindow {
  return { window: "five_hour", status: "ok", usedRatio: 0.88, resetsAt: null, observedAt, ...patch };
}

describe("accountQuotaRatio", () => {
  it("takes the largest active ratio, even if the local run count is higher", () => {
    const provider = account({ windowCount: 10, quota: [limit(), limit({ window: "weekly", usedRatio: 0.92 })] });
    expect(accountQuotaRatio(provider, now)).toBe(0.92);
  });

  it("counts an exhausted window as full with no reported ratio", () => {
    expect(accountQuotaRatio(account({ quota: [limit({ status: "exhausted", usedRatio: null })] }), now)).toBe(1);
  });

  it("clamps finite quota ratios between zero and one", () => {
    expect(accountQuotaRatio(account({ quota: [limit({ usedRatio: 1.2 })] }), now)).toBe(1);
    expect(accountQuotaRatio(account({ windowCount: 10, quota: [limit({ usedRatio: -0.2 })] }), now)).toBe(0);
  });

  it("falls back to the run count once an explicit reset time is reached", () => {
    const provider = account({ windowCount: 3, quota: [limit({ resetsAt: observedAt, status: "exhausted" })] });
    expect(accountQuotaRatio(provider, now)).toBe(0.3);
  });

  it("expires undated resets after their window lengths", () => {
    const provider = account({ windowCount: 3, quota: [limit(), limit({ window: "weekly", usedRatio: 0.7 })] });
    expect(accountQuotaRatio(provider, Date.parse("2026-01-01T05:00:00Z"))).toBe(0.7);
    expect(accountQuotaRatio(provider, Date.parse("2026-01-08T00:00:00Z"))).toBe(0.3);
  });

  it("skips missing and nonfinite readings before clamping the run count fallback", () => {
    const provider = account({ windowCount: 12, quota: [limit({ usedRatio: null }), limit({ usedRatio: Infinity })] });
    expect(accountQuotaRatio(provider, now)).toBe(1);
    expect(accountQuotaRatio({ ...provider, windowLimit: 0 }, now)).toBeNull();
  });

  it("uses the run count for older account records without quota", () => {
    const provider = account({ windowCount: 2 });
    Reflect.deleteProperty(provider, "quota");
    expect(accountQuotaRatio(provider, now)).toBe(0.2);
  });
});

describe("quotaTone", () => {
  it("marks quota at 85 percent as warning and at 95 percent as danger", () => {
    expect(quotaTone(null, "healthy")).toBe("neutral");
    expect(quotaTone(0.84, "healthy")).toBe("neutral");
    expect(quotaTone(0.849, "healthy")).toBe("neutral");
    expect(quotaTone(0.85, "healthy")).toBe("warning");
    expect(quotaTone(0.94, "healthy")).toBe("warning");
    expect(quotaTone(0.949, "healthy")).toBe("warning");
    expect(quotaTone(0.95, "healthy")).toBe("danger");
  });

  it("marks an account that has hit its limit or gone offline as danger", () => {
    expect(quotaTone(null, "cooldown")).toBe("danger");
    expect(quotaTone(0, "unavailable")).toBe("danger");
  });
});

describe("summarizeAccounts", () => {
  it("shows an idle pill with no accounts", () => {
    expect(summarizeAccounts([], now)).toEqual({
      enabledCount: 0, totalCount: 0, pillLabel: "No accounts", tone: "idle", warningBadge: null
    });
  });

  it("uses a singular label for one enabled account", () => {
    expect(summarizeAccounts([account()], now)).toEqual({
      enabledCount: 1, totalCount: 1, pillLabel: "1 account", tone: "ready", warningBadge: null
    });
  });

  it("shows four healthy accounts without a warning badge", () => {
    expect(summarizeAccounts([account(), account(), account(), account()], now)).toEqual({
      enabledCount: 4, totalCount: 4, pillLabel: "4 accounts", tone: "ready", warningBadge: null
    });
  });

  it("shows an idle pill when all accounts are disabled", () => {
    expect(summarizeAccounts([account({ enabled: false, healthStatus: "unavailable" })], now)).toEqual({
      enabledCount: 0, totalCount: 1, pillLabel: "All accounts off", tone: "idle", warningBadge: null
    });
  });

  it("stays idle while the only enabled account is being checked", () => {
    const providers = [account({ healthStatus: "unknown" }), account({ enabled: false, windowCount: 10 })];
    expect(summarizeAccounts(providers, now)).toEqual({
      enabledCount: 1, totalCount: 2, pillLabel: "1 account", tone: "idle", warningBadge: null
    });
  });

  it.each([
    [0.88, "warning", "attention", "Primary 88%"],
    [0.98, "danger", "failed", "Primary 98%"]
  ] as const)("reports a ratio of %s on the pill and progress bar", (usedRatio, barTone, tone, warningBadge) => {
    const provider = account({ quota: [limit({ usedRatio })] });
    expect(quotaTone(accountQuotaRatio(provider, now), provider.healthStatus)).toBe(barTone);
    expect(summarizeAccounts([provider], now)).toMatchObject({ tone, warningBadge });
  });

  it("draws attention to an enabled account that has hit its limit", () => {
    const provider = account({ label: "Backup account", healthStatus: "cooldown" });
    expect(summarizeAccounts([provider], now)).toMatchObject({ tone: "attention", warningBadge: "Backup limit" });
  });

  it("shows when an enabled account is offline", () => {
    const provider = account({ healthStatus: "unavailable" });
    expect(summarizeAccounts([provider], now)).toMatchObject({ tone: "failed", warningBadge: "Primary offline" });
  });

  it("prioritizes the badge while reflecting any failed account in the pill tone", () => {
    const limited = account({ label: "Backup", healthStatus: "cooldown" });
    const offline = account({ label: "Other", healthStatus: "unavailable" });
    const critical = account({ quota: [limit({ usedRatio: 0.98 })] });
    const warning = account({ quota: [limit()] });
    expect(summarizeAccounts([warning, critical], now)).toMatchObject({ tone: "failed", warningBadge: "Primary 98%" });
    expect(summarizeAccounts([critical, offline], now)).toMatchObject({ tone: "failed", warningBadge: "Other offline" });
    expect(summarizeAccounts([offline, limited], now)).toMatchObject({ tone: "failed", warningBadge: "Backup limit" });
  });

  it("surfaces an active warning status even without a numeric ratio", () => {
    const provider = account({ label: "Secondary", windowCount: 1, quota: [limit({ status: "warning", usedRatio: null })] });
    expect(summarizeAccounts([provider], now)).toMatchObject({ tone: "attention", warningBadge: "Secondary low" });
  });

  it("resets stale local window counts after 5 hours", () => {
    const provider = account({ windowCount: 10, windowLimit: 10, windowStartedAt: "2025-12-31T18:00:00Z" });
    expect(effectiveWindowCount(provider, now)).toBe(0);
    expect(accountQuotaRatio(provider, now)).toBe(0);
    expect(summarizeAccounts([provider], now)).toMatchObject({ tone: "ready", warningBadge: null });
  });

  it("uses configured windowDurationSec shorter and longer than 5 hours", () => {
    const oneHour = account({ windowCount: 10, windowLimit: 10, windowDurationSec: 3600, windowStartedAt: "2025-12-31T22:00:00Z" });
    expect(effectiveWindowCount(oneHour, now)).toBe(0);
    expect(accountQuotaRatio(oneHour, now)).toBe(0);
    expect(nextQuotaExpiry([oneHour], now)).toBeNull();

    const oneDay = account({ windowCount: 10, windowLimit: 10, windowDurationSec: 86400, windowStartedAt: "2025-12-31T12:00:00Z" });
    expect(effectiveWindowCount(oneDay, now)).toBe(10);
    expect(accountQuotaRatio(oneDay, now)).toBe(1);
    expect(nextQuotaExpiry([oneDay], now)).toBe(Date.parse("2026-01-01T12:00:00Z"));
  });

  it("returns the earliest future quota expiry for timer scheduling", () => {
    const later = account({ quota: [limit({ resetsAt: "2026-01-01T02:00:00Z" })] });
    const sooner = account({ quota: [limit({ resetsAt: "2026-01-01T00:30:00Z" })] });
    expect(nextQuotaExpiry([later, sooner], now)).toBe(Date.parse("2026-01-01T00:30:00Z"));
    expect(nextQuotaExpiry([account()], now)).toBeNull();
  });

  it("breaks badge ties by ratio and shortens the first word of the label", () => {
    const smaller = account({ label: "Backup", quota: [limit()] });
    const larger = account({ label: "  International team  ", quota: [limit({ usedRatio: 0.926 })] });
    expect(summarizeAccounts([smaller, larger], now).warningBadge).toBe("Internationa 93%");
  });
});
