import { joinDraft, splitDraft } from "./attachments";
export function quoteInto(draft: string, selection: string): string {
  if (!selection.trim()) return draft;
  const prefix = draft.replace(/(?:\r?\n)+$/, "");
  const quote = selection.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  return `${prefix ? prefix + "\n\n" : ""}${quote}\n\n`;
}

/** Null when the result would be longer than the box can send. */
export function quoteWithin(draft: string, selection: string, limit: number): string | null {
  const { text, refs } = splitDraft(draft);
  const next = joinDraft(quoteInto(text, selection), refs);
  return next.trim().length > limit ? null : next;
}

/** Where the quote button hangs: above the selection, but never outside the feed. Null when nothing of it shows. */
export function quoteAnchorTop(selection: { top: number; bottom: number }, feed: { top: number; bottom: number }): number | null {
  if (selection.bottom <= feed.top || selection.top >= feed.bottom) return null;
  return Math.max(selection.top, feed.top + 32);
}
