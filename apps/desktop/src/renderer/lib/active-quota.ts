import type { QuotaNoticeView, SelectionState } from "@acp/shared";

export function activeWarning(state: SelectionState | undefined, notices: QuotaNoticeView[], now = Date.now()) {
  if (!state || state.selection.mode !== "pinned") return;
  const account = state.selection[state.activeSlot ?? "primary"]?.accountId;
  return notices.find(notice => notice.accountId === account && notice.status === "warning" && Date.parse(notice.endsAt) > now);
}
