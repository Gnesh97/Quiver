export interface TextMatch {
  start: { chunk: number; offset: number };
  end: { chunk: number; offset: number };
}

function fold(text: string): string {
  return text.replace(/./gu, (char) => char === "İ" || char === "ı" ? "i" : char.toLowerCase());
}

export function matchOffsets(chunks: readonly string[], query: string): TextMatch[] {
  if (!query) return [];
  const text = fold(chunks.join(""));
  const needle = fold(query);
  const matches: TextMatch[] = [];
  let chunk = 0;
  let base = 0;

  function position(index: number, end: boolean) {
    // At a node boundary, end belongs to the preceding node and start to the next.
    while (base + chunks[chunk]!.length < index + (end ? 0 : 1)) {
      base += chunks[chunk]!.length;
      chunk++;
    }
    return { chunk, offset: index - base };
  }

  let index = text.indexOf(needle);
  while (index !== -1) {
    const end = index + needle.length;
    matches.push({ start: position(index, false), end: position(end, true) });
    index = text.indexOf(needle, end);
  }
  return matches;
}
