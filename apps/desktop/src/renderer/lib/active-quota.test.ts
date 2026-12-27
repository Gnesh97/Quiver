import type { QuotaNoticeView, SelectionState } from "@acp/shared";
import { expect, it } from "vitest";
import { activeWarning } from "./active-quota";

it("only warns for the active account, even with a scheduled change", () => {
  const target = { accountId: "a", model: "gpt-6-luna", reasoningEffort: "high" } as const;
  const state: SelectionState = {
    selection: { mode: "pinned", primary: target, fallback: { ...target, accountId: "b" } },
    revision: 3, activeSlot: "fallback", nextSelection: { mode: "auto" }
  };
  const notice: QuotaNoticeView = {
    id: "1", revision: 2, accountId: "a", window: "weekly", endsAt: "2026-06-30T00:00:00Z", status: "warning"
  };
  const active = { ...notice, accountId: "b", id: "2" };
  const now = Date.parse("2026-06-29T00:00:00Z");
  expect(activeWarning(state, [notice, active], now)).toBe(active);
  expect(activeWarning(state, [notice, { ...active, status: "dismissed" }], now)).toBeUndefined();
  expect(activeWarning(state, [active], Date.parse(active.endsAt))).toBeUndefined();
  expect(activeWarning({ ...state, selection: { mode: "auto" } }, [active], now)).toBeUndefined();
});
