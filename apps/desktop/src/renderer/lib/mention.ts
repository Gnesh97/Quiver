export function mentionQuery(text: string, caret: number): { query: string; start: number } | null {
  const match = /(?:^|\s)@([^\s@":]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1]!;
  return { query, start: caret - query.length - 1 };
}

export function takeMention(text: string, start: number, caret: number, path: string): { text: string; caret: number } {
  const suffix = /^[^\s@":]*/.exec(text.slice(caret))![0];
  const trailing = /[.,;!?…)\]}]*$/.exec(suffix)![0];
  // Punctuation stays in the draft, unless the chosen path already ends with it ("[slug]").
  let taken = trailing.length;
  while (taken > 0 && !path.endsWith(trailing.slice(0, taken))) taken--;
  const end = caret + suffix.length - trailing.length + taken;
  const mention = /\s/.test(path) ? '@"' + path + '"' : "@" + path;
  return {
    text: text.slice(0, start) + mention + text.slice(end),
    caret: start + mention.length,
  };
}

/** The text cut at its @ file mentions, for showing them apart from the rest. */
export function splitMentions(text: string): { value: string; mention: boolean }[] {
  const parts: { value: string; mention: boolean }[] = [];
  let start = 0;
  for (const match of text.matchAll(/(?<!\S)@(?:"[^"\n]+"|[^\s@"]+)/g)) {
    const value = match[0].replace(/[.,;:!?…]+$/, "");
    if (value === "@" || value.startsWith("@attachment:")) continue;
    if (match.index > start) parts.push({ value: text.slice(start, match.index), mention: false });
    parts.push({ value, mention: true });
    start = match.index + value.length;
  }
  if (start < text.length) parts.push({ value: text.slice(start), mention: false });
  return parts;
}

export type DraftPiece = { value: string; kind: "text" | "mention" | "quote-mark" | "quote" };

/** The draft cut into what the box shows differently: quoted lines and @ file mentions. */
export function draftPieces(text: string): DraftPiece[] {
  return text.split(/(\n)/).flatMap((line): DraftPiece[] => line.startsWith(">")
    ? [{ value: ">", kind: "quote-mark" }, { value: line.slice(1), kind: "quote" }]
    : splitMentions(line).map(({ value, mention }) => ({ value, kind: mention ? "mention" : "text" })));
}
