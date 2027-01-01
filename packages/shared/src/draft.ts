/** Starts the list of attached files at the end of a draft. Invisible to whoever reads the text. */
const ATTACHED = "\u2063";
const REF_LIST = /^@[^\n]+(?:\n@[^\n]+)*$/;

/** What was typed, and the files attached to it. */
export function splitDraft(value: string): { text: string; refs: string[] } {
  const at = value.lastIndexOf(ATTACHED);
  const tail = value.slice(at + 1).trimEnd();
  if (at < 0 || !REF_LIST.test(tail)) return { text: value, refs: [] };
  return { text: value.slice(0, at).replace(/\n$/, ""), refs: tail.split("\n") };
}

export function joinDraft(text: string, refs: readonly string[]): string {
  if (!refs.length) return text;
  return (text ? text + "\n" : "") + ATTACHED + [...new Set(refs)].join("\n");
}
