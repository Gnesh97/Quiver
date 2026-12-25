import type { ProviderState, QuotaWindow } from "@acp/shared";

const WEEK_SEC = 7 * 24 * 3600;
/** 0.5 - 0.3 is a hair under 0.2 in floating point. */
const EPSILON = 1e-9;

/**
 * How full an account is, from 0 to 1: the highest of what we counted ourselves and what the CLI reported
 * for windows that have not reset. A report without a ratio adds nothing unless it warns or is exhausted.
 */
export function usedRatio(
  state: ProviderState,
  windows: QuotaWindow[],
  windowDurationSec: number,
  now: number,
  criticalRatio: number
): number {
  const counted = state.windowStartedAt !== null && now - Date.parse(state.windowStartedAt) < windowDurationSec * 1000
    ? state.windowCount / state.windowLimit
    : 0;
  const reported = windows
    .filter((w) => {
      const lastsSec = w.window === "weekly" ? WEEK_SEC : windowDurationSec;
      const end = w.resetsAt === null ? Date.parse(w.observedAt) + lastsSec * 1000 : Date.parse(w.resetsAt);
      return end > now;
    })
    .map((w) => w.status === "exhausted" ? 1 : w.usedRatio ?? (w.status === "warning" ? criticalRatio : 0));
  return Math.min(1, Math.max(counted, ...reported));
}

/**
 * The same accounts in the order to try them. Those below the critical ratio come first, in priority order
 * unless one has clearly more room; the rest follow, emptiest first. None is dropped.
 */
export function orderByQuota<T extends { id: string; priority: number }>(
  candidates: T[],
  used: (id: string) => number,
  opts: {
    weight: "routine" | "heavy";
    criticalRatio: number;
    minHeadroomGain: number;
    hasTopModel: (id: string) => boolean;
  }
): T[] {
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority);
  const below = sorted.filter((c) => used(c.id) < opts.criticalRatio);
  const above = sorted.filter((c) => used(c.id) >= opts.criticalRatio).sort((a, b) => used(a.id) - used(b.id));

  const emptierFirst = (group: T[]): T[] => {
    const first = group[0];
    if (!first) return group;
    let best = first;
    for (const candidate of group) {
      const gain = used(first.id) - used(candidate.id);
      if (gain >= opts.minHeadroomGain - EPSILON && used(candidate.id) < used(best.id)) best = candidate;
    }
    return [best, ...group.filter((c) => c !== best)];
  };

  if (opts.weight === "routine") return [...emptierFirst(below), ...above];
  return [
    ...emptierFirst(below.filter((c) => opts.hasTopModel(c.id))),
    ...emptierFirst(below.filter((c) => !opts.hasTopModel(c.id))),
    ...above
  ];
}
