import type { EvidenceBundlePayload } from "@acp/shared";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The one line that answers "can I trust this change?". */
export function checksSummary(bundle: Pick<EvidenceBundlePayload, "checks" | "audit">): { ok: boolean; text: string } {
  const failed = bundle.checks.filter((check) => !check.ok).length;
  const notes = plural(bundle.audit?.findings.length ?? 0, "review note");
  if (failed > 0) return { ok: false, text: `${failed} of ${plural(bundle.checks.length, "check")} failed · ${notes}` };
  const serious = bundle.audit?.findings.some((finding) => finding.severity === "high") ?? false;
  const state = serious ? "Review found a serious problem" : bundle.checks.length === 0 ? "No checks configured" : "All checks passed";
  return { ok: !serious, text: `${state} · ${notes}` };
}
