import { describe, expect, it } from "vitest";
import { deriveReplyDurationMs, formatDuration, formatFullTimestamp, formatLiveElapsed, formatMessageTimestamp } from "./time";

const now = Date.parse("2026-06-15T12:00:00Z");
const opts = { locale: "en-GB", timeZone: "UTC", is24Hour: true };

describe("message timestamps", () => {
  it.each([
    ["2026-06-15T01:34:56Z", "01:34"],
    ["2026-05-02T01:34:56Z", "2 May 01:34"],
    ["2025-05-02T01:34:56Z", "2 May 2025 01:34"],
    ["invalid", ""]
  ])("formats %s", (input, expected) => {
    expect(formatMessageTimestamp(input, now, opts)).toBe(expected);
  });

  it("uses the requested zone for the calendar day and accepts epoch milliseconds", () => {
    const input = Date.parse("2026-06-14T23:34:00Z");
    expect(formatMessageTimestamp(input, now, { ...opts, timeZone: "Europe/Istanbul" })).toBe("02:34");
  });

  it("includes seconds and year in the tooltip", () => {
    expect(formatFullTimestamp("2026-06-15T01:34:56Z", opts)).toBe("15 June 2026 at 01:34:56");
    expect(formatFullTimestamp("invalid", opts)).toBe("");
    expect(formatFullTimestamp(Infinity, opts)).toBe("");
  });
});

it.each([
  [0, "<1s"], [999, "<1s"], [1_000, "1s"], [59_400, "59s"], [59_600, "1m"],
  [72_000, "1m 12s"], [3_599_600, "1h"], [3_840_000, "1h 4m"], [-5, ""], [NaN, ""]
] as const)("formats a completed duration of %i ms", (ms, expected) => {
  expect(formatDuration(ms)).toBe(expected);
});

it.each([
  [59_900, "59s"], [60_000, "1m"], [3_840_000, "1h 4m"], [-5, "0s"], [NaN, "0s"]
] as const)("formats a live duration of %i ms", (ms, expected) => {
  expect(formatLiveElapsed(ms)).toBe(expected);
});

describe("reply duration", () => {
  const user = { role: "user", createdAt: "2026-06-15T12:00:00Z" } as const;
  const reply = { role: "assistant", createdAt: "2026-06-15T12:00:12Z" } as const;

  it("measures only from an immediately preceding user message", () => {
    expect(deriveReplyDurationMs([user, reply], 1)).toBe(12_000);
    expect(deriveReplyDurationMs([user, { ...user, role: "system" }, reply], 2)).toBeNull();
  });

  it("rejects consecutive replies, missing pairs, invalid timestamps and clock skew", () => {
    expect(deriveReplyDurationMs([user, reply, reply], 2)).toBeNull();
    expect(deriveReplyDurationMs([user], 0)).toBeNull();
    expect(deriveReplyDurationMs([reply], 0)).toBeNull();
    expect(deriveReplyDurationMs([user, { ...reply, createdAt: "invalid" }], 1)).toBeNull();
    expect(deriveReplyDurationMs([{ ...user, createdAt: reply.createdAt }, { ...reply, createdAt: user.createdAt }], 1)).toBeNull();
  });
});
