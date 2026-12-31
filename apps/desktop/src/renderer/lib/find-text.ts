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

/** matchOffsets, but a match never leaves its block: neighbours with the same block are searched together. */
export function matchBlocks(chunks: readonly string[], blocks: readonly unknown[], query: string): TextMatch[] {
  const matches: TextMatch[] = [];
  for (let first = 0, next = 1; first < chunks.length; first = next++) {
    while (next < chunks.length && blocks[next] === blocks[first]) next++;
    for (const { start, end } of matchOffsets(chunks.slice(first, next), query)) {
      matches.push({
        start: { chunk: start.chunk + first, offset: start.offset },
        end: { chunk: end.chunk + first, offset: end.offset }
      });
    }
  }
  return matches;
}
