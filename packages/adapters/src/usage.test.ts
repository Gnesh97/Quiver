import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ErrorRules } from "@acp/shared";
import { readCodexRollout } from "./codex-rollout.js";
import { getAdapter } from "./index.js";

const fixture = (name: string) =>
  fs.readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8").trim().split("\n");
const json = (line: string) => JSON.parse(line) as Record<string, unknown>;

const claude = getAdapter("claude-code");
const codex = getAdapter("codex-cli");
const agy = getAdapter("antigravity-cli");
const [claudeLimit, claudeResult] = fixture("claude-usage.jsonl").map(json) as [Record<string, unknown>, Record<string, unknown>];

const now = new Date(2026, 11, 25, 12, 0, 0);
const threadId = "00000000-0000-7000-8000-000000000001";
const rules: ErrorRules = { rate_limit: ["rate[ _-]?limit", "usage limit reached"], auth: [], transient: [] };

const tmpDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function codexHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-codex-"));
  tmpDirs.push(dir);
  return dir;
}

/** `dayOffset` counts from `now` in local time, like the folders codex makes. */
function writeRollout(home: string, dayOffset: number, lines: string[], name = threadId): string {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
  const dir = path.join(home, "sessions", String(day.getFullYear()),
    String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-25T12-00-00-${name}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

const tokenCount = (rateLimits: unknown) => JSON.stringify({
  timestamp: "2026-12-25T08:00:00.000Z", type: "event_msg", payload: { type: "token_count", rate_limits: rateLimits }
});

const limits = tokenCount({
  primary: { used_percent: 90, window_minutes: 300, resets_at: 1798209600 },
  secondary: { used_percent: 100, window_minutes: 10080, resets_in_seconds: 3600 }
});

it("marks Codex and Antigravity usage as session totals", () => {
  expect(codex.usageIsSessionTotal).toBe(true);
  expect(agy.usageIsSessionTotal).toBe(true);
  expect(claude.usageIsSessionTotal).toBeUndefined();
});

describe("claude usage and limits", () => {
  it("reads claude usage and limit state", () => {
    expect(claude.readUsage!(claudeResult)).toEqual({ inputTokens: 60421, cachedInputTokens: 0, outputTokens: 4 });
    expect(claude.readUsage!(claudeLimit)).toBeNull();
    expect(claude.readQuota!(claudeLimit, now)).toEqual([{
      window: "five_hour", usedRatio: null, resetsAt: new Date(1798195200 * 1000).toISOString(),
      status: "ok", observedAt: now.toISOString()
    }]);
    expect(claude.readQuota!(claudeResult, now)).toEqual([]);
  });

  it("takes a model-specific weekly window only when it is used up", () => {
    const read = (status: string) =>
      claude.readQuota!({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "seven_day_opus" } }, now);
    expect(read("allowed")).toEqual([]);
    expect(read("allowed_warning")).toEqual([]);
    expect(read("rejected")).toMatchObject([{ window: "weekly", status: "exhausted" }]);
  });

  it("takes resetsAt in seconds or milliseconds", () => {
    const read = (info: Record<string, unknown>) =>
      claude.readQuota!({ type: "rate_limit_event", rate_limit_info: info }, now);
    const iso = new Date(1798195200000).toISOString();
    expect(read({ status: "allowed_warning", rateLimitType: "seven_day", resetsAt: 1798195200000, utilization: 0.9 }))
      .toMatchObject([{ window: "weekly", usedRatio: 0.9, resetsAt: iso, status: "warning" }]);
    expect(read({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1798195200 }))
      .toMatchObject([{ resetsAt: iso, status: "exhausted" }]);
    expect(read({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1e20 })).toMatchObject([{ resetsAt: null }]);
    expect(read({ status: "allowed", rateLimitType: "overage" })).toEqual([]);
    expect(read({ status: "new_status", rateLimitType: "five_hour" })).toEqual([]);
  });
});

describe("codex usage and limits", () => {
  it("reads codex usage without cached tokens", () => {
    const usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 };
    expect(codex.readUsage!({ type: "turn.completed", usage })).toEqual({ inputTokens: 20, cachedInputTokens: 80, outputTokens: 7 });
    expect(codex.readUsage!(json(fixture("codex-usage.jsonl")[0]!))).toBeNull();
  });

  it("never reports negative input tokens", () => {
    const usage = { input_tokens: 5, cached_input_tokens: 9, output_tokens: 1 };
    expect(codex.readUsage!({ type: "turn.completed", usage })).toMatchObject({ inputTokens: 0 });
  });

  it("reports a failed turn as an error with its message", () => {
    const line = fixture("codex-usage.jsonl")[1]!;
    const event = codex.parseLine(line, "stdout");
    expect(event.type).toBe("run.error");
    expect(event.summary).toContain("hit your usage limit");
    expect(codex.classifyError(event.summary, rules).errorClass).toBe("rate_limit");
  });

  it("reads codex windows from a rollout file", async () => {
    const home = codexHome();
    writeRollout(home, 0, ["x".repeat(300 * 1024), limits, tokenCount(null)], `${threadId}_another-id`);
    const observedAt = "2026-12-25T08:00:00.000Z";
    expect(await readCodexRollout(threadId, home, now)).toEqual([
      { window: "five_hour", usedRatio: 0.9, resetsAt: new Date(1798209600 * 1000).toISOString(), status: "ok", observedAt },
      { window: "weekly", usedRatio: 1, resetsAt: "2026-12-25T09:00:00.000Z", status: "exhausted", observedAt }
    ]);
  });

  it("returns nothing for a null rate_limits", async () => {
    const home = codexHome();
    writeRollout(home, 0, fixture("codex-rollout.jsonl"));
    expect(await readCodexRollout(threadId, home, now)).toEqual([]);
  });

  it("ignores a malformed line", async () => {
    const home = codexHome();
    writeRollout(home, 0, [limits, "{ \"token_count\": broken", "null", tokenCount("?"), tokenCount({ primary: {} })]);
    expect(await readCodexRollout(threadId, home, now)).toHaveLength(2);
  });

  it("finds no rollout for an unknown thread", async () => {
    const home = codexHome();
    expect(await readCodexRollout(threadId, home, now)).toEqual([]);
    writeRollout(home, 0, [limits]);
    expect(await readCodexRollout("11111111-1111-1111-1111-111111111111", home, now)).toEqual([]);
    expect(await readCodexRollout("rollout-2026", home, now)).toEqual([]);
    expect(await readCodexRollout("../../x", home, now)).toEqual([]);
  });

  it("finds a rollout dated tomorrow or two days ago", async () => {
    for (const offset of [1, -2]) {
      const home = codexHome();
      writeRollout(home, offset, [limits]);
      expect(await readCodexRollout(threadId, home, now)).toHaveLength(2);
    }
    const old = codexHome();
    writeRollout(old, -3, [limits]);
    expect(await readCodexRollout(threadId, old, now)).toEqual([]);
  });
});

describe("retry delay", () => {
  it("is capped at 8 days", () => {
    for (const text of [`rate limit, retry-after: ${"9".repeat(400)}`, "rate limit, try again in 999999999999 hours"]) {
      expect(codex.classifyError(text, rules).retryAfterSec).toBe(8 * 24 * 3600);
    }
  });
});

describe("agy usage and limits", () => {
  const result = (usage: Record<string, number>) => ({ event: "result", result: { usage } });

  it("reads agy output tokens with thinking tokens already included", () => {
    const usage = { input_tokens: 10, output_tokens: 4, thinking_tokens: 3, cache_read_tokens: 2 };
    expect(agy.readUsage!(result(usage))).toEqual({ inputTokens: 10, cachedInputTokens: 2, outputTokens: 4 });
    expect(agy.readUsage!(json(fixture("agy-usage.jsonl")[0]!))).toBeNull();
  });

  it("classifies a reached agy quota and reads when it resets", () => {
    const event = agy.parseLine(fixture("agy-usage.jsonl")[0]!, "stdout");
    expect(event.type).toBe("run.error");
    expect(agy.classifyError(event.summary, rules)).toMatchObject({ errorClass: "rate_limit", retryAfterSec: 20494, modelScoped: true });
    expect(agy.classifyError("429 quota reached", rules).modelScoped).toBeUndefined();
  });
});
