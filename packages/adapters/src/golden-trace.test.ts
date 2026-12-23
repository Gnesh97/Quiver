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

  it("replays agy-success and extracts conversation_id, tool step, and final result", () => {
    const events = replay("antigravity-cli", "agy-success.jsonl");
    expect(events[0]?.externalSessionId).toBe("22222222-2222-4222-8222-222222222222");
    expect(events[1]).toMatchObject({ type: "run.tool", summary: "run_command", highSignal: true });
    expect(events[2]).toMatchObject({ type: "run.output", summary: "step_update", highSignal: false });
    expect(events[3]).toMatchObject({ type: "run.output", summary: "Updated README.md", highSignal: true });
    expect(events[4]).toMatchObject({
      type: "run.output",
      summary: "Updated README.md and tests passed.",
      highSignal: true,
      externalSessionId: "22222222-2222-4222-8222-222222222222"
    });
  });

  it("classifies agy-rate-limit error result deterministically", () => {
    const events = replay("antigravity-cli", "agy-rate-limit.jsonl");
    const err = events.find((e) => e.type === "run.error");
    expect(err).toBeDefined();
    const classified = getAdapter("antigravity-cli").classifyError(err!.summary, rules);
    expect(classified.errorClass).toBe("rate_limit");
    expect(classified.retryAfterSec).toBe(45);
  });

  it("maps a failed agy tool step to run.error", () => {
    const line = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "tool", tool_name: "run_command", tool_info: { error: { message: "denied" } } }
    });
    expect(getAdapter("antigravity-cli").parseLine(line, "stdout")).toMatchObject({
      type: "run.error",
      summary: "denied",
      highSignal: true
    });
  });

  it("builds agy commands and passes --prefixed prompts verbatim", () => {
    const agy = getAdapter("antigravity-cli");
    const base = ["--output-format", "stream-json", "--mode", "accept-edits"];
    expect(agy.buildCommand({ cwd: "/repo", prompt: "--check-this" })).toEqual({
      command: "agy",
      args: ["-p", "--check-this", ...base],
      cwd: "/repo"
    });
    expect(agy.buildCommand({ cwd: "/repo", prompt: "hi", settingsFile: "/data/s.json" }).args).toEqual([
      "-p", "hi", ...base, "--settings", "/data/s.json"
    ]);
    expect(agy.buildResumeCommand({ cwd: "/repo", sessionId: "c1", prompt: "more", settingsFile: "/data/s.json" }).args).toEqual([
      "-p", "more", ...base, "--conversation", "c1", "--settings", "/data/s.json"
    ]);
  });

  it("places claude --settings before the -- prompt separator", () => {
    const claude = getAdapter("claude-code");
    const input = { cwd: "/repo", prompt: "hi", settingsFile: "/data/s.json" };
    for (const { args } of [claude.buildCommand(input), claude.buildResumeCommand({ ...input, sessionId: "c1" })]) {
      expect(args.slice(-4)).toEqual(["--settings", "/data/s.json", "--", "hi"]);
    }
    expect(claude.buildCommand({ cwd: "/repo", prompt: "hi" }).args).not.toContain("--settings");
  });

  it("builds CLI deny-list settings payloads per adapter", async () => {
    const { buildCliSettingsPayload } = await import("./index.js");
    const rulesFor = (p: string) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`];
    const windows = { permissions: { deny: [...rulesFor("//c/repo/.env"), ...rulesFor("/c/repo/.env")] } };

    expect(buildCliSettingsPayload("claude-code", ["C:\\repo\\.env"])).toEqual(windows);
    expect(buildCliSettingsPayload("claude-code", ["C:\\repo\\.env", "C:/repo/.env"])).toEqual(windows);
    expect(buildCliSettingsPayload("claude-code", ["/repo/.env"])).toEqual({
      permissions: { deny: [...rulesFor("//repo/.env"), ...rulesFor("/repo/.env")] }
    });
    expect(buildCliSettingsPayload("antigravity-cli", ["C:\\repo\\.env"])).toEqual({
      permissions: { deny: ["read_file(C:\\repo\\.env)", "write_file(C:\\repo\\.env)"] }
    });
    expect(buildCliSettingsPayload("codex-cli", ["C:\\repo\\.env"])).toBeNull();
    expect(buildCliSettingsPayload("claude-code", [])).toBeNull();
  });
});
