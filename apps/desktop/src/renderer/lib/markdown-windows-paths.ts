export function isWindowsAbsolutePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value) || value.startsWith("\\\\");
}

const NAMED_REFERENCES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", "\""],
  ["apos", "'"],
]);
const DESTINATION_ESCAPE =
  /\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])|&#([0-9]{1,7});|&#[xX]([a-fA-F0-9]{1,6});|&(amp|lt|gt|quot|apos);/g;

export function decodeMarkdownDestination(raw: string): string {
  return raw.replace(DESTINATION_ESCAPE, (_match, escaped, decimal, hex, named) => {
    if (escaped !== undefined) return escaped;
    if (named !== undefined) return NAMED_REFERENCES.get(named)!;
    const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
    if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return "\uFFFD";
    return String.fromCodePoint(code);
  });
}

interface MarkdownNode {
  readonly type: string;
  readonly children?: readonly MarkdownNode[];
  readonly identifier?: string;
  data?: { hProperties?: Record<string, unknown> };
  url?: string;
  value?: string;
}

interface DestinationContext {
  readonly stack: readonly MarkdownNode[];
  resume(): string;
  sliceSerialize(token: unknown): string;
}

interface EscapeContext {
  readonly stack: readonly MarkdownNode[];
}

interface MinimalProcessor {
  data(): object;
}

const treesWithWindowsDefinitions = new WeakSet<MarkdownNode>();

function keepPathDestination(this: DestinationContext, token: unknown) {
  const decoded = this.resume();
  const authored = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  if (!node) return;
  if (!isWindowsAbsolutePath(authored)) {
    node.url = decoded;
    return;
  }

  node.url = decodeMarkdownDestination(authored.replaceAll("\\", "\\\\"));
  if (node.type === "link") setPathDisplay(node, node.url);
  if (node.type === "definition" && this.stack[0]) {
    treesWithWindowsDefinitions.add(this.stack[0]);
  }
}

const WHITESPACE = /\s/g;
const UNFINISHED_DRIVE_PATH = /(?:^|\W)[A-Za-z]:(?:[\\/]\S*)?$/;
const wordScans = new WeakMap<MarkdownNode, { scannedTo: number; wordStart: number; inPath: boolean }>();

function keepProsePathEscape(this: EscapeContext) {
  const parent = this.stack.at(-1);
  if (parent?.type === "fragment") return;
  const text = parent?.children?.at(-1);
  if (text?.type !== "text" || text.value === undefined) return;

  let scan = wordScans.get(text);
  if (!scan) {
    scan = { scannedTo: 0, wordStart: 0, inPath: false };
    wordScans.set(text, scan);
  }
  WHITESPACE.lastIndex = scan.scannedTo;
  while (WHITESPACE.exec(text.value)) {
    scan.wordStart = WHITESPACE.lastIndex;
    scan.inPath = false;
  }

  // Check only newly appended text plus enough overlap for a drive prefix.
  const end = text.value.length - 1;
  const start = Math.max(scan.wordStart, scan.scannedTo - 3);
  const boundary = start > scan.wordStart && /\w/.test(text.value[start - 1]!) ? "0" : "";
  if (scan.inPath || UNFINISHED_DRIVE_PATH.test(boundary + text.value.slice(start, end))) {
    if (text.value[end] !== "\\") {
      text.value = `${text.value.slice(0, end)}\\${text.value[end]}`;
    }
    scan.inPath = true;
  } else if (text.value[end] === ":") {
    // An escaped drive colon opts out for the rest of this path.
    scan.wordStart = text.value.length;
  }
  scan.scannedTo = text.value.length;
}

function setPathDisplay(node: MarkdownNode, url: string | undefined) {
  if (url !== undefined && isWindowsAbsolutePath(url)) {
    const data = node.data ??= {};
    // Preserve the display text through the renderer's URL normalization.
    (data.hProperties ??= {}).dataWindowsPath = url;
  }
}

function keepReferenceDisplays(tree: MarkdownNode): MarkdownNode {
  if (!treesWithWindowsDefinitions.has(tree)) return tree;

  const definitions = new Map<string, string>();
  const references: MarkdownNode[] = [];
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "linkReference") references.push(node);
    if (node.type === "definition" && node.identifier !== undefined && node.url !== undefined) {
      const id = node.identifier.toUpperCase();
      if (!definitions.has(id)) definitions.set(id, node.url);
    }
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index--) {
      pending.push(node.children![index]!);
    }
  }
  for (const node of references) {
    if (node.identifier !== undefined) setPathDisplay(node, definitions.get(node.identifier.toUpperCase()));
  }
  return tree;
}

export function remarkKeepWindowsPaths(this: MinimalProcessor) {
  const data = this.data() as { fromMarkdownExtensions?: unknown[] };
  (data.fromMarkdownExtensions ??= []).push({
    exit: {
      resourceDestinationString: keepPathDestination,
      definitionDestinationString: keepPathDestination,
      characterEscape: keepProsePathEscape,
    },
    transforms: [keepReferenceDisplays],
  });
}
