import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveExecutable } from "@acp/core";
import type { AdapterHealthResult, ClassifiedError, ErrorClass, ErrorRules } from "@acp/shared";

const execFileAsync = promisify(execFile);

function parseRetryAfterSec(text: string): number | null {
  const retryHeader = /retry-after\s*[:=]\s*(\d+)/i.exec(text);
  if (retryHeader?.[1]) return Math.max(1, Number(retryHeader[1]));

  const tryAgain = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hours?)\b/i.exec(text);
  if (tryAgain?.[1] && tryAgain[2]) {
    const val = Number(tryAgain[1]);
    const unit = tryAgain[2].toLowerCase();
    if (unit.startsWith("ms") || unit.startsWith("milli")) return Math.max(1, Math.ceil(val / 1000));
    if (unit.startsWith("h")) return Math.max(1, Math.ceil(val * 3600));
    if (unit.startsWith("m")) return Math.max(1, Math.ceil(val * 60));
    return Math.max(1, Math.ceil(val));
  }

  const resetIso = /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(text);
  if (resetIso?.[1]) {
    const diffSec = Math.ceil((Date.parse(resetIso[1]) - Date.now()) / 1000);
    if (Number.isFinite(diffSec) && diffSec > 0) return diffSec;
  }
  return null;
}

export function classifyError(text: string, rules: ErrorRules): ClassifiedError {
  const summary = text.trim().slice(0, 300);
  const categories: Array<[ErrorClass, string[]]> = [
    ["rate_limit", rules.rate_limit],
    ["auth", rules.auth],
    ["transient", rules.transient]
  ];
  for (const [errorClass, patterns] of categories) {
    for (const pattern of patterns) {
      if (new RegExp(pattern, "i").test(text)) {
        return {
          errorClass,
          retryAfterSec: errorClass === "rate_limit" ? parseRetryAfterSec(text) : null,
          matchedRule: pattern,
          summary
        };
      }
    }
  }
  return { errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary };
}

export async function probeCliVersion(binary: string, timeoutMs = 20_000): Promise<AdapterHealthResult> {
  try {
    const resolved = resolveExecutable(binary, ["--version"]);
    const { stdout, stderr } = await execFileAsync(resolved.command, resolved.args, {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs
    });
    const version = (stdout || stderr).trim().split(/\r?\n/)[0] ?? null;
    return { ok: true, version, error: null };
  } catch (err: unknown) {
    // `killed` is set when execFile ends the process itself: the CLI is there but slow.
    const timedOut = (err as { killed?: boolean }).killed === true;
    return { ok: false, version: null, error: err instanceof Error ? err.message : String(err), timedOut };
  }
}
