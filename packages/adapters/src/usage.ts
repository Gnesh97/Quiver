import type { TokenUsage } from "@acp/shared";

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : null;

/** A missing or odd count is 0; a report with nothing but zeros is no report. */
export function tokenUsage(input: unknown, cached: unknown, output: unknown): TokenUsage | null {
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const usage = { inputTokens: count(input), cachedInputTokens: count(cached), outputTokens: count(output) };
  return usage.inputTokens || usage.cachedInputTokens || usage.outputTokens ? usage : null;
}

/** Epoch seconds as an ISO time, or null when it is not a usable date. */
export function isoFromSeconds(seconds: number): string | null {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999 ? null : date.toISOString();
}
