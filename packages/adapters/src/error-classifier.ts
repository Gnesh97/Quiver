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

  // agy: "Resets in 5h41m34s."
  const resetsIn = /resets? in\s+(?=\d)(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:(\d+)s)?/i.exec(text);
  if (resetsIn) {
    const diffSec = Number(resetsIn[1] ?? 0) * 3600 + Number(resetsIn[2] ?? 0) * 60 + Number(resetsIn[3] ?? 0);
    if (diffSec > 0) return diffSec;
  }

  const resetIso = /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(text);
  if (resetIso?.[1]) {
    const diffSec = Math.ceil((Date.parse(resetIso[1]) - Date.now()) / 1000);
    if (Number.isFinite(diffSec) && diffSec > 0) return diffSec;
  }
  // Codex names a local date instead: "try again at Dec 27th, 2026 1:06 AM."
  const resetDate = /try again at\s+([A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th)?(, \d{4} \d{1,2}:\d{2} [AP]M)/.exec(text);
  if (resetDate) {
    const diffSec = Math.ceil((Date.parse(`${resetDate[1]}${resetDate[2]}`) - Date.now()) / 1000);
    if (diffSec > 0) return diffSec;
  }
  return null;
}

/** A longer wait is a misread number, and a huge one is no date at all. */
const MAX_RETRY_AFTER_SEC = 8 * 24 * 3600;

function cappedRetryAfterSec(text: string): number | null {
  const sec = parseRetryAfterSec(text);
  return sec === null ? null : Math.min(sec, MAX_RETRY_AFTER_SEC);
}

/** Wording of CLIs that a user's own provider file may predate; that file is never overwritten on upgrade. */
const BUILT_IN_RATE_LIMIT = ["hit your ([\\w-]+ )?limit", "quota reached"];

export function classifyError(text: string, rules: ErrorRules): ClassifiedError {
  const summary = text.trim().slice(0, 300);
  const categories: Array<[ErrorClass, string[]]> = [
    ["rate_limit", [...rules.rate_limit, ...BUILT_IN_RATE_LIMIT]],
    ["auth", rules.auth],
    ["transient", rules.transient]
  ];
  for (const [errorClass, patterns] of categories) {
    for (const pattern of patterns) {
      const match = new RegExp(pattern, "i").exec(text);
      if (match) {
        return {
          errorClass,
          retryAfterSec: errorClass === "rate_limit" ? cappedRetryAfterSec(text) : null,
          matchedRule: pattern,
          // From the matching line on: a CLI's startup warnings would otherwise fill the summary.
          summary: text.slice(text.lastIndexOf("\n", match.index) + 1).trim().slice(0, 300)
        };
      }
    }
  }
  return { errorClass: "unknown", retryAfterSec: null, matchedRule: null, summary };
}

export async function probeCliVersion(binary: string, timeoutMs = 20_000, env?: NodeJS.ProcessEnv): Promise<AdapterHealthResult> {
  try {
    const resolved = resolveExecutable(binary, ["--version"]);
    const { stdout, stderr } = await execFileAsync(resolved.command, resolved.args, {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      ...(env ? { env } : {})
    });
    const version = (stdout || stderr).trim().split(/\r?\n/)[0] ?? null;
    return { ok: true, version, error: null };
  } catch (err: unknown) {
    // `killed` is set when execFile ends the process itself: the CLI is there but slow.
    const timedOut = (err as { killed?: boolean }).killed === true;
    return { ok: false, version: null, error: err instanceof Error ? err.message : String(err), timedOut };
  }
}
