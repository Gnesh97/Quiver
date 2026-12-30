export function quoteInto(draft: string, selection: string): string {
  if (!selection.trim()) return draft;
  const prefix = draft.replace(/(?:\r?\n)+$/, "");
  const quote = selection.split(/\r?\n/).map((line) => `> ${line}`).join("\n");
  return `${prefix ? prefix + "\n\n" : ""}${quote}\n\n`;
}
