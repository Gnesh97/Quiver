import type { EvidenceBundlePayload } from "@acp/shared";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The one line that answers "can I trust this change?". */
export function checksSummary(bundle: Pick<EvidenceBundlePayload, "checks" | "audit">): { ok: boolean; partial: boolean; text: string } {
  const failed = bundle.checks.filter((check) => !check.ok).length;
  const notes = plural(bundle.audit?.findings.length ?? 0, "review note");
  const partial = bundle.audit !== null && "partial" in bundle.audit && bundle.audit.partial === true;
  const serious = bundle.audit?.findings.some((finding) => finding.severity === "high") ?? false;
  const ok = failed === 0 && !serious;
  const warning = partial ? " · partial review" : "";
  if (failed > 0) return { ok, partial, text: `${failed} of ${plural(bundle.checks.length, "check")} failed${warning} · ${notes}` };
  if (serious) return { ok, partial, text: `Review found a serious problem${warning} · ${notes}` };
  const state = partial ? "Partial review: not the whole change was reviewed"
    : bundle.checks.length === 0 ? "No checks configured" : "All checks passed";
  return { ok, partial, text: `${state} · ${notes}` };
}
