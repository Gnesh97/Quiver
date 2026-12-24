import { describe, expect, it } from "vitest";
import type { EvidenceBundlePayload } from "@acp/shared";
import { checksSummary } from "./checks";

const bundle = (ok: boolean[], severities: string[] = []) => ({
  checks: ok.map((value) => ({ ok: value })),
  audit: { findings: severities.map((severity) => ({ severity })) }
}) as unknown as EvidenceBundlePayload;

describe("checksSummary", () => {
  it("says what passed, what failed and how many notes there are", () => {
    expect(checksSummary(bundle([true, true], ["low"]))).toEqual({ ok: true, text: "All checks passed · 1 review note" });
    expect(checksSummary(bundle([true, false]))).toEqual({ ok: false, text: "1 of 2 checks failed · 0 review notes" });
    expect(checksSummary(bundle([]))).toEqual({ ok: true, text: "No checks configured · 0 review notes" });
    expect(checksSummary(bundle([true], ["high"]))).toEqual({ ok: false, text: "Review found a serious problem · 1 review note" });
  });
});
