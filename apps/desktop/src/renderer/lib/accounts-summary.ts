import type { ProviderState } from "@acp/shared";
import type { Tone } from "./copy";

export type QuotaTone = "neutral" | "warning" | "danger";

export type AccountsSummary = {
  enabledCount: number;
  totalCount: number;
  pillLabel: string;
  tone: Tone;
  warningBadge: string | null;
};

const WARNING_RATIO = 0.85;
const DANGER_RATIO = 0.95;
const FIVE_HOUR_MS = 5 * 3600 * 1000;
const WEEKLY_MS = 7 * 24 * 3600 * 1000;

function quotaExpiry(limit: ProviderState["quota"][number]): number {
  const lasts = limit.window === "weekly" ? WEEKLY_MS : FIVE_HOUR_MS;
  return limit.resetsAt ? Date.parse(limit.resetsAt) : Date.parse(limit.observedAt) + lasts;
}

function hasActiveWarning(provider: ProviderState, now: number): boolean {
  return (provider.quota ?? []).some((limit) => quotaExpiry(limit) > now && limit.status === "warning");
}

function localWindowDurationMs(provider: ProviderState): number {
  return provider.windowDurationSec && provider.windowDurationSec > 0
    ? provider.windowDurationSec * 1000
    : FIVE_HOUR_MS;
}

export function effectiveWindowCount(provider: ProviderState, now: number): number {
  if (provider.windowLimit <= 0) return 0;
  if (!provider.windowStartedAt) return provider.windowCount;
  const startedMs = Date.parse(provider.windowStartedAt);
  if (!Number.isFinite(startedMs)) return provider.windowCount;
  return startedMs + localWindowDurationMs(provider) > now ? provider.windowCount : 0;
}

export function nextQuotaExpiry(providers: ProviderState[], now: number): number | null {
  let next: number | null = null;
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const limit of provider.quota ?? []) {
      const expiresAt = quotaExpiry(limit);
      if (expiresAt > now && (next === null || expiresAt < next)) next = expiresAt;
    }
    if (provider.windowStartedAt && provider.windowCount > 0 && provider.windowLimit > 0) {
      const expiresAt = Date.parse(provider.windowStartedAt) + localWindowDurationMs(provider);
      if (Number.isFinite(expiresAt) && expiresAt > now && (next === null || expiresAt < next)) next = expiresAt;
    }
  }
  return next;
}

export function accountQuotaRatio(provider: ProviderState, now: number): number | null {
  let maxRatio: number | null = null;
  for (const limit of provider.quota ?? []) {
    if (quotaExpiry(limit) <= now) continue;

    if (limit.status === "exhausted") return 1;
    if (limit.usedRatio !== null && Number.isFinite(limit.usedRatio)) {
      maxRatio = Math.max(maxRatio ?? 0, Math.min(1, Math.max(0, limit.usedRatio)));
    }
  }

  if (maxRatio !== null) return maxRatio;
  if (provider.windowLimit <= 0) return null;
  return Math.min(1, Math.max(0, effectiveWindowCount(provider, now) / provider.windowLimit));
}

export function quotaTone(ratio: number | null, healthStatus: ProviderState["healthStatus"]): QuotaTone {
  if (healthStatus === "cooldown" || healthStatus === "unavailable" || (ratio !== null && ratio >= DANGER_RATIO)) {
    return "danger";
  }
  return ratio !== null && ratio >= WARNING_RATIO ? "warning" : "neutral";
}

export function summarizeAccounts(providers: ProviderState[], now: number): AccountsSummary {
  const totalCount = providers.length;
  const enabled = providers.filter((provider) => provider.enabled);
  const enabledCount = enabled.length;
  const pillLabel = totalCount === 0 ? "No accounts"
    : enabledCount === 0 ? "All accounts off"
    : `${enabledCount} ${enabledCount === 1 ? "account" : "accounts"}`;

  let tone: Tone = "idle";
  let warningBadge: string | null = null;
  let badgePriority = 0;
  let badgeRatio = -1;

  for (const provider of enabled) {
    const ratio = accountQuotaRatio(provider, now);
    const limited = provider.healthStatus === "cooldown";
    const offline = provider.healthStatus === "unavailable";
    const critical = ratio !== null && ratio >= DANGER_RATIO;
    const warning = (ratio !== null && ratio >= WARNING_RATIO) || hasActiveWarning(provider, now);

    if (offline || critical) tone = "failed";
    else if (tone !== "failed" && (limited || warning)) tone = "attention";
    else if (tone === "idle" && provider.healthStatus === "healthy") tone = "ready";

    const priority = limited ? 4 : offline ? 3 : critical ? 2 : warning ? 1 : 0;
    const comparableRatio = ratio ?? -1;
    if (priority === 0 || priority < badgePriority || (priority === badgePriority && comparableRatio <= badgeRatio)) continue;

    const shortLabel = (provider.label.trim().split(/\s+/)[0] || provider.label).slice(0, 12);
    const detail = limited ? "limit"
      : offline ? "offline"
      : (critical || (ratio !== null && ratio >= WARNING_RATIO)) ? `${Math.round(comparableRatio * 100)}%`
      : "low";
    warningBadge = `${shortLabel} ${detail}`;
    badgePriority = priority;
    badgeRatio = comparableRatio;
  }

  return { enabledCount, totalCount, pillLabel, tone, warningBadge };
}
