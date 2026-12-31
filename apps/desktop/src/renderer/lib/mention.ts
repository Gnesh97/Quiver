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
