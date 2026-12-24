import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runProcess } from "@acp/core";
import { getAdapter } from "./index.js";

const PROMPT = "Reply with the single word OK. Do not run commands and do not create or change any file.";

const clis = await Promise.all(["codex-cli", "claude-code", "antigravity-cli"].map(async (id) => {
  const adapter = getAdapter(id);
  const health = await adapter.healthCheck();
  // Only an absent binary is skipped; a CLI that is installed but broken has to fail.
  return { adapter, id, binary: adapter.binary, missing: !health.ok && /ENOENT/.test(health.error ?? "") };
}));

describe("live adapter smoke", () => {
  for (const { adapter, id, binary, missing } of clis) {
    it.skipIf(missing)(`${id}: one read-only prompt with ${binary}${missing ? " (not installed)" : ""}`, async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-live-"));
      try {
        execFileSync("git", ["init", "--quiet"], { cwd });
        const cmd = adapter.buildCommand({ cwd, prompt: PROMPT, readOnly: true });
        const env = { ...process.env };
        delete env.CLAUDECODE;
        // Rejects on a non-zero exit or a timeout, with the CLI's output in the message.
        const output = await runProcess(cmd.command, cmd.args, { cwd: cmd.cwd, env, timeoutMs: 180_000 });
        const events = (["stdout", "stderr"] as const).flatMap((stream) =>
          output[stream].split(/\r?\n/).filter((line) => line.trim()).map((line) => adapter.parseLine(line, stream)));

        // highSignal and no `raw`: an answer read from the JSON stream, not a plain text line.
        expect(events.some((e) => e.type === "run.output" && e.highSignal && !("raw" in e.data)), output.stdout).toBe(true);
        if (adapter.capabilities.supportsSessionResume) {
          expect(events.find((e) => e.externalSessionId)?.externalSessionId, output.stdout).toBeTruthy();
        }
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    });
  }
});
