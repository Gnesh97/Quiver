import type { EvidenceBundlePayload, Task } from "@acp/shared";
import { scrubSecretsAndPii } from "./context-compiler.js";

const MAX_TITLE = 72;
const MAX_CELL = 200;
const MAX_SUMMARY = 2000;
const MAX_FINDINGS = 20;

// An absolute path: a drive, a network share, or a slash that starts at least two segments.
const LOCAL_PATHS = [
  /file:\/\/[^\s"'`|<>()]*/gi,
  /(?<![\p{L}\p{N}_])[A-Za-z]:[\\/][^\s"'`|<>()]*/gu,
  /(?<![\\\p{L}\p{N}_])\\\\[\p{L}\p{N}_.$-]+\\[^\s"'`|<>()]*/gu,
  /(?<![\p{L}\p{N}_.\/\\-])~[\\/][^\s"'`|<>()]+/gu,
  /(?<![\p{L}\p{N}_.\/\\-])\/(?=[\p{L}\p{N}_.@+-]+\/)[^\s"'`|<>()]*/gu
];

/** Finds a folder of this machine as whole path segments, with either slash. Null for "/", which every path has. */
function folderPattern(root: string): RegExp | null {
  const parts = root.replace(/[\\/]+$/, "").split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (parts.every((part) => !part)) return null;
  // Neither "src/root" nor "/rootfs" is "/root".
  return new RegExp(`(?<![\\p{L}\\p{N}_.\\-][\\\\/]*)${parts.join("[\\\\/]+")}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, "giu");
}

export function mentionsFolder(text: string, roots: string[]): boolean {
  return roots.some((root) => {
    const pattern = folderPattern(root);
    return pattern !== null && text.search(pattern) >= 0;
  });
}

/** For text others can read: no secrets, no addresses, no paths of this machine. `roots` become ".". */
export function cleanPublicText(text: string, roots: string[] = []): string {
  // The longest first: a folder inside another one must not be cut in half.
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    const pattern = folderPattern(root);
    if (pattern) text = text.replace(pattern, ".");
  }
  for (const pattern of LOCAL_PATHS) text = text.replace(pattern, "[path]");
  return scrubSecretsAndPii(text).text;
}

/** Text of an agent or of an issue must not notify people or close issues when GitHub reads it. */
function inert(text: string): string {
  return text
    .replace(/@(?=[\p{L}\p{N}_])/gu, "@\u200b")
    .replace(/\b((?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+)(\S*?(?:#|GH-|\/issues\/))(?=\d)/gi, "$1$2\u200b");
}

export function prTitle(task: Pick<Task, "prompt">, roots?: string[]): string {
  return inert(cleanPublicText(task.prompt, roots)).trim().split(/\r?\n/)[0]!.slice(0, MAX_TITLE);
}

export function buildPrBody({ task, evidence, issueNumber, closes = true, roots }: {
  task: Pick<Task, "prompt">;
  evidence: {
    checks: EvidenceBundlePayload["checks"];
    audit: (Pick<NonNullable<EvidenceBundlePayload["audit"]>, "summary" | "findings"> & { partial?: boolean }) | null;
  };
  issueNumber: number | null;
  /** False when this pull request is only a part of what the issue asks. */
  closes?: boolean;
  roots?: string[];
}): string {
  const clean = (text: string, max: number) => inert(cleanPublicText(text, roots)).slice(0, max);
  const line = (text: string, max = MAX_CELL) => clean(text, max).replace(/\s+/g, " ").trim();
  const cell = (text: string) => line(text).replace(/\|/g, "\\|");
  const { audit, checks } = evidence;
  const findings = (audit?.findings ?? []).slice(0, MAX_FINDINGS)
    .map((f) => `- ${f.severity}${f.filePath ? `, ${line(f.filePath)}` : ""}: ${line(f.summary, 500)}`);
  return [
    prTitle(task, roots),
    "## Checks",
    ["| Check | Command | Result |", "| --- | --- | --- |",
      ...checks.map((c) => `| ${c.name} | ${cell(c.command)} | ${c.ok ? "Passed" : "Failed"} |`)].join("\n"),
    "## Review",
    audit ? [
      ...(audit.partial ? ["Partial review: the reviewer did not see the whole change."] : []),
      clean(audit.summary, MAX_SUMMARY),
      ...(findings.length > 0 ? [findings.join("\n")] : [])
    ].join("\n\n") : "No review is available.",
    ...(issueNumber ? [`${closes ? "Closes" : "Part of"} #${issueNumber}`] : [])
  ].join("\n\n") + "\n";
}
