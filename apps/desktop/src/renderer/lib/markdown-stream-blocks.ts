export function githubHeadingSlug(text: string): string {
  return text.trim().toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, "")
    .replace(/ /g, "-");
}

const BLANK_LINE = /^[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const CONTAINER_MARKERS = /^(?:[ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+))+/;
const REFERENCE_DEFINITION =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
const FENCE = /^([ \t]*)(`{3,}|~{3,})/;
const HTML = /<(?:\/?[A-Za-z]|[!?])/;
const SETEXT_UNDERLINE = /^[ \t]*(?:=+|-+)[ \t]*$/;
const DOCUMENT_CONTAINER = /^ {0,3}(?::::|\$\$|\\\[)/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]+|$)/;

export interface MarkdownStreamBlocks {
  readonly finished: readonly string[];
  /** Offset of the tail in the normalized text. */
  readonly finishedLength: number;
  readonly tail: string;
}

interface StreamCheckpoint {
  readonly prefix: string;
  readonly finished: readonly string[];
  readonly headingKeys: ReadonlySet<string>;
}

const MAX_CACHED_STREAMS = 8;
const MAX_CACHED_PREFIX_CHARS = 512_000;
const EMPTY_FINISHED: readonly string[] = [];
const EMPTY_HEADING_KEYS: ReadonlySet<string> = new Set();
const checkpoints: StreamCheckpoint[] = [];
let cachedPrefixChars = 0;

function startsNewBlock(line: string): boolean {
  return !BLANK_LINE.test(line) && !/^[ \t\uFEFF]/.test(line) && !LIST_ITEM.test(line);
}

function findCheckpoint(text: string): number {
  let bestIndex = -1;
  let bestLength = 0;
  for (let index = checkpoints.length - 1; index >= 0; index--) {
    const { prefix } = checkpoints[index]!;
    if (prefix.length <= bestLength || text.length <= prefix.length || !text.startsWith(prefix)) {
      continue;
    }
    // Appending to the first line can turn it into a list marker that joins the prefix.
    const newline = text.indexOf("\n", prefix.length);
    if (startsNewBlock(text.slice(prefix.length, newline === -1 ? undefined : newline))) {
      bestIndex = index;
      bestLength = prefix.length;
    }
  }
  return bestIndex;
}

function rememberCheckpoint(index: number, checkpoint: StreamCheckpoint) {
  if (index !== -1) cachedPrefixChars -= checkpoints.splice(index, 1)[0]!.prefix.length;
  if (checkpoint.prefix.length > MAX_CACHED_PREFIX_CHARS) return;
  while (
    checkpoints.length >= MAX_CACHED_STREAMS ||
    cachedPrefixChars + checkpoint.prefix.length > MAX_CACHED_PREFIX_CHARS
  ) {
    cachedPrefixChars -= checkpoints.shift()!.prefix.length;
  }
  checkpoints.push(checkpoint);
  cachedPrefixChars += checkpoint.prefix.length;
}

/** Split at safe block boundaries and reuse the completed prefix as the tail grows. */
export function splitMarkdownStreamBlocks(text: string): MarkdownStreamBlocks | null {
  const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  const index = findCheckpoint(normalized);
  const base = checkpoints[index];
  const startOffset = base?.prefix.length ?? 0;
  const source = normalized.slice(startOffset);
  if ((!base && source.startsWith("\uFEFF")) || source.includes("[^") || REFERENCE_DEFINITION.test(source)) {
    return null;
  }

  let finished: string[] | undefined;
  let headingKeys: Set<string> | undefined;
  const tailHeadingKeys: string[] = [];
  let blockStart = 0;
  let lineStart = 0;
  let afterBlank = false;
  let afterContent = false;
  let hasList = false;
  let fence: string | undefined;

  for (const line of source.split("\n")) {
    const offset = lineStart;
    lineStart += line.length + 1;

    if (fence) {
      const marker = FENCE.exec(line);
      if (marker && /^ {0,3}$/.test(marker[1]!) && marker[2]!.startsWith(fence) &&
          BLANK_LINE.test(line.slice(marker[0].length))) {
        fence = undefined;
      }
      continue;
    }
    if (BLANK_LINE.test(line)) {
      afterBlank = true;
      afterContent = false;
      continue;
    }
    if (afterBlank && offset > blockStart && startsNewBlock(line)) {
      finished ??= [...(base?.finished ?? EMPTY_FINISHED)];
      finished.push(source.slice(blockStart, offset));
      blockStart = offset;
      tailHeadingKeys.length = 0;
      hasList = false;
    }

    const content = line.replace(CONTAINER_MARKERS, "");
    const marker = FENCE.exec(content);
    if (marker && (marker[2]![0] === "~" || !content.slice(marker[0].length).includes("`"))) {
      // A fence in a container depends on its indentation and the container's lifetime.
      if (content !== line || (hasList && marker[1]!.length > 0)) return null;
      if (/^ {0,3}$/.test(marker[1]!)) fence = marker[2];
    }

    if (!fence) {
      if (HTML.test(content) || DOCUMENT_CONTAINER.test(content) ||
          (afterContent && SETEXT_UNDERLINE.test(content))) return null;

      const heading = ATX_HEADING.exec(content);
      if (heading) {
        const headingText = content.slice(heading[0].length);
        // Inline markup and closing hashes need the full parser to determine the heading text.
        if (/[_~`[\]<&\\$#]/.test(headingText)) return null;
        const key = githubHeadingSlug(headingText).replaceAll("ς", "σ");
        if ((headingKeys ?? base?.headingKeys)?.has(key)) return null;
        headingKeys ??= new Set(base?.headingKeys);
        headingKeys.add(key);
        tailHeadingKeys.push(key);
      }
    }

    hasList ||= LIST_ITEM.test(line);
    afterBlank = false;
    afterContent = !fence;
  }

  const finishedLength = startOffset + blockStart;
  if (finished) {
    for (const key of tailHeadingKeys) headingKeys?.delete(key);
    rememberCheckpoint(index, {
      prefix: normalized.slice(0, finishedLength),
      finished,
      headingKeys: headingKeys ?? base?.headingKeys ?? EMPTY_HEADING_KEYS,
    });
  } else if (base) {
    rememberCheckpoint(index, base);
  }
  return { finished: finished ?? base?.finished ?? EMPTY_FINISHED, finishedLength, tail: source.slice(blockStart) };
}

export function splitMarkdownBlocks(text: string): string[] | null {
  const split = splitMarkdownStreamBlocks(text);
  return split && [...split.finished, split.tail];
}
