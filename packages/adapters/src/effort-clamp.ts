import type { EffortLevel } from "@acp/shared";

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

export function clampEffort(effort: EffortLevel, supported: readonly EffortLevel[]): EffortLevel {
  if (supported.includes(effort)) return effort;

  const requestedRank = EFFORT_ORDER.indexOf(effort);
  const clamped = EFFORT_ORDER.findLast((level, rank) => rank <= requestedRank && supported.includes(level))
    ?? EFFORT_ORDER.find((level) => supported.includes(level));
  if (clamped === undefined) throw new RangeError("At least one supported effort level is required");
  return clamped;
}
