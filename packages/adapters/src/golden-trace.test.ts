import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ErrorRules } from "@acp/shared";
import { getAdapter } from "./index.js";

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");
const rules: ErrorRules = {
  rate_limit: ["rate[ _-]?limit", "too many requests", "\\b429\\b", "usage limit reached"],
  auth: ["unauthorized", "\\b401\\b", "login (required|needed)"],
  transient: ["econnreset", "\\b503\\b"]
};

function replay(adapterId: string, fixture: string) {
  const adapter = getAdapter(adapterId);
  const lines = fs
    .readFileSync(path.join(fixturesDir, fixture), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  return lines.map((l) => adapter.parseLine(l, "stdout"));
}

describe("Golden Trace Replay", () => {
  it("replays codex-success and extracts thread_id, tool_call, and agent_message", () => {
    const events = replay("codex-cli", "codex-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(events.some((e) => e.type === "run.tool" && e.highSignal)).toBe(true);
    expect(events.some((e) => e.type === "run.output" && e.highSignal && e.summary.includes("README.md"))).toBe(true);
  });

  it("classifies codex-rate-limit retry-after seconds deterministically", () => {
    const events = replay("codex-cli", "codex-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("codex-cli").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(120);
  });

  it("replays claude-success and extracts session_id, tool_use, and result", () => {
    const events = replay("claude-code", "claude-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(events.some((e) => e.type === "run.tool" && e.highSignal)).toBe(true);
    expect(events.some((e) => e.type === "run.output" && e.highSignal && e.summary.includes("All checks passed"))).toBe(true);
  });

  it("classifies claude-rate-limit Retry-After header deterministically", () => {
    const events = replay("claude-code", "claude-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("claude-code").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(90);
  });

  it("handles claude error event type and resolves binaries safely in probeCliVersion", async () => {
    const claude = getAdapter("claude-code");
    const errEv = claude.parseLine(JSON.stringify({ type: "error", message: "API overload" }), "stdout");
    expect(errEv).toMatchObject({ type: "run.error", summary: "API overload", highSignal: true });

    const { probeCliVersion } = await import("./error-classifier.js");
    const okHealth = await probeCliVersion(process.execPath);
    expect(okHealth.ok).toBe(true);
    expect(okHealth.version).toMatch(/^v\d+/);

    const missingHealth = await probeCliVersion("definitely-missing-cli-binary-xyz");
    expect(missingHealth.ok).toBe(false);
    expect(missingHealth.version).toBeNull();
    expect(missingHealth.error).toBeTruthy();
  });

  it("parses millisecond and fractional retry-after durations accurately", async () => {
    const { classifyError } = await import("./error-classifier.js");
    expect(classifyError("429 rate limit, try again in 20ms", rules).retryAfterSec).toBe(1);
    expect(classifyError("429 rate limit, try again in 1.242s", rules).retryAfterSec).toBe(2);
    expect(classifyError("429 rate limit, try again in 2m", rules).retryAfterSec).toBe(120);
  });
});
