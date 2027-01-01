import { describe, expect, it } from "vitest";
import type { EvidenceBundlePayload } from "@acp/shared";
import { checksSummary } from "./checks";

const bundle = (ok: boolean[], severities: string[] = [], partial?: boolean) => ({
  checks: ok.map((value) => ({ ok: value })),
  audit: { findings: severities.map((severity) => ({ severity })), ...(partial ? { partial } : {}) }
}) as unknown as EvidenceBundlePayload;

describe("checksSummary", () => {
  it("says what passed, what failed and how many notes there are", () => {
    expect(checksSummary(bundle([true, true], ["low"]))).toEqual({ ok: true, partial: false, text: "All checks passed · 1 review note" });
    expect(checksSummary(bundle([true, false]))).toEqual({ ok: false, partial: false, text: "1 of 2 checks failed · 0 review notes" });
    expect(checksSummary(bundle([]))).toEqual({ ok: true, partial: false, text: "No checks configured · 0 review notes" });
    expect(checksSummary(bundle([true], ["high"]))).toEqual({ ok: false, partial: false, text: "Review found a serious problem · 1 review note" });
  });

  it("shows a partial review alongside a failed check", () => {
    expect(checksSummary(bundle([false], [], true))).toEqual({
      ok: false, partial: true, text: "1 of 1 check failed · partial review · 0 review notes"
    });
  });

  it("warns about partial coverage even when checks pass", () => {
    expect(checksSummary(bundle([true], [], true))).toEqual({
      ok: true, partial: true, text: "Partial review: not the whole change was reviewed · 0 review notes"
    });
  });

  it("keeps serious findings visible in a partial review", () => {
    expect(checksSummary(bundle([true], ["high"], true))).toEqual({
      ok: false, partial: true, text: "Review found a serious problem · partial review · 1 review note"
    });
  });
});
