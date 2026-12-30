export function quoteInto(draft: string, selection: string): string {
  if (!selection.trim()) return draft;
  const prefix = draft.replace(/(?:\r?\n)+$/, "");
  const quote = selection.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  return `${prefix ? prefix + "\n\n" : ""}${quote}\n\n`;
}

/** Null when the result would be longer than the box can send. */
export function quoteWithin(draft: string, selection: string, limit: number): string | null {
  const next = quoteInto(draft, selection);
  return next.trim().length > limit ? null : next;
}
