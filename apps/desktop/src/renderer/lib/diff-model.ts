import { classifyChangedFile, type ChangedFileKind } from "./changed-file-kind";

export type DiffFileStatus = "A" | "M" | "D" | "R";
export type DiffLineKind = "context" | "add" | "del";

export type DiffLine = {
  kind: DiffLineKind;
  oldLineNo: number | null;
  newLineNo: number | null;
  text: string;
  rawLine: string;
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
};

export type ParsedDiffFile = {
  key: string;
  oldPath: string;
  path: string;
  status: DiffFileStatus;
  kind: ChangedFileKind;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

export type WordDiffPart = { text: string; changed: boolean };

export type SplitRow = {
  left: DiffLine | null;
  right: DiffLine | null;
  leftParts?: WordDiffPart[];
  rightParts?: WordDiffPart[];
};

export type DiffFileGroup = { dir: string; files: ParsedDiffFile[] };

const GIT_PATH_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  '"': '"', "\\": "\\",
};
const pathDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const GIT_HEADER_PATHS = /^("(?:\\.|[^"\\])*"|a\/.+) ("(?:\\.|[^"\\])*"|b\/.+)$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const GIT_WHITESPACE = /[ \t\r\n]/g;

function unquotePath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (escape, char?: string) => {
    if (char !== undefined) return GIT_PATH_ESCAPES[char] ?? char;
    const bytes = [...escape.matchAll(/\\([0-7]{3})/g)].map((match) => parseInt(match[1]!, 8));
    return pathDecoder.decode(Uint8Array.from(bytes));
  });
}

function patchPath(path: string, prefix: "a/" | "b/"): string {
  const withoutTimestamp = path.startsWith('"') ? path : path.split(/\t(?=\d{4}-\d{2}-\d{2}|\d{2}:\d{2}|$)/, 1)[0]!;
  const decoded = unquotePath(withoutTimestamp);
  return decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
}

function gitHeaderPaths(paths: string): [oldPath: string, newPath: string] {
  // Unquoted paths may contain spaces and even " b/". Identical names disambiguate
  // mode-only patches. Renames supply their own paths in the extended headers.
  const middle = paths.indexOf(" ", Math.floor(paths.length / 2));
  if (paths.startsWith("a/") && middle !== -1 && paths.startsWith("b/", middle + 1)) {
    const oldPath = paths.slice(2, middle);
    const newPath = paths.slice(middle + 3);
    if (oldPath === newPath) return [oldPath, newPath];
  }
  const match = GIT_HEADER_PATHS.exec(paths);
  return match ? [patchPath(match[1]!, "a/"), patchPath(match[2]!, "b/")] : ["", ""];
}

function contextLine(text: string, oldLineNo: number, newLineNo: number): DiffLine {
  return { kind: "context", oldLineNo, newLineNo, text, rawLine: " " + text };
}

export function parseUnifiedDiff(diff: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let file: ParsedDiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLineNo = 0;
  let newLineNo = 0;

  function finishFile() {
    if (!file) return;
    file.path ||= file.oldPath;
    file.oldPath ||= file.path;
    if (!file.path) return;
    file.key = file.path;
    file.kind = classifyChangedFile(file.path);
    if (file.status === "M" && file.oldPath !== file.path) file.status = "R";
    files.push(file);
  }

  function startFile(oldPath: string, path: string) {
    finishFile();
    file = {
      key: "", oldPath, path, status: "M", kind: "code", binary: false,
      additions: 0, deletions: 0, hunks: [],
    };
    hunk = undefined;
    return file;
  }

  const lines = diff.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!;
    if (rawLine.startsWith("diff --git ")) {
      startFile(...gitHeaderPaths(rawLine.slice("diff --git ".length)));
      continue;
    }
    if (rawLine === "\\ No newline at end of file") continue;

    const match = HUNK_HEADER.exec(rawLine);
    if (file && !file.binary && match) {
      oldLineNo = Number(match[1]);
      newLineNo = Number(match[3]);
      hunk = {
        header: rawLine,
        oldStart: oldLineNo,
        oldCount: Number(match[2] ?? 1),
        newStart: newLineNo,
        newCount: Number(match[4] ?? 1),
        lines: [],
      };
      file.hunks.push(hunk);
      if (hunk.oldCount === 0 && hunk.newCount === 0) hunk = undefined;
      continue;
    }

    if (file && hunk) {
      if (rawLine === "") {
        hunk.lines.push(contextLine("", oldLineNo++, newLineNo++));
      } else {
        const text = rawLine.slice(1);
        switch (rawLine[0]) {
          case " ":
            hunk.lines.push(contextLine(text, oldLineNo++, newLineNo++));
            break;
          case "-":
            hunk.lines.push({ kind: "del", oldLineNo: oldLineNo++, newLineNo: null, text, rawLine });
            file.deletions++;
            break;
          case "+":
            hunk.lines.push({ kind: "add", oldLineNo: null, newLineNo: newLineNo++, text, rawLine });
            file.additions++;
            break;
          default:
            continue;
        }
      }
      if (oldLineNo - hunk.oldStart >= hunk.oldCount && newLineNo - hunk.newStart >= hunk.newCount) {
        hunk = undefined;
      }
      continue;
    }

    const nextLine = lines[index + 1];
    if (rawLine.startsWith("--- ") && nextLine?.startsWith("+++ ")) {
      const oldPath = patchPath(rawLine.slice(4), "a/");
      const newPath = patchPath(nextLine.slice(4), "b/");
      const current = !file || file.hunks.length > 0 ? startFile("", "") : file;
      if (oldPath === "/dev/null") current.status = "A";
      else current.oldPath = oldPath;
      if (newPath === "/dev/null") current.status = "D";
      else current.path = newPath;
      index++;
      continue;
    }

    if (!file) continue;
    if (rawLine.startsWith("new file mode ")) file.status = "A";
    else if (rawLine.startsWith("deleted file mode ")) file.status = "D";
    else if (rawLine.startsWith("rename from ")) {
      file.oldPath = unquotePath(rawLine.slice("rename from ".length));
      file.status = "R";
    } else if (rawLine.startsWith("rename to ")) {
      file.path = unquotePath(rawLine.slice("rename to ".length));
      file.status = "R";
    } else if (rawLine.startsWith("Binary files ") || rawLine === "GIT binary patch") {
      file.binary = true;
    }
  }
  finishFile();
  return files;
}

function tokenize(text: string): string[] {
  return text.match(/[\p{L}\p{N}\p{M}_]+|\s+|\S/gu) ?? [];
}

function appendPart(parts: WordDiffPart[], text: string, changed: boolean) {
  if (text === "") return;
  const previous = parts.at(-1);
  if (previous?.changed === changed) previous.text += text;
  else parts.push({ text, changed });
}

export function computeWordDiff(
  oldText: string,
  newText: string,
): { oldParts: WordDiffPart[]; newParts: WordDiffPart[] } {
  const oldParts: WordDiffPart[] = [];
  const newParts: WordDiffPart[] = [];
  const tooLong = oldText.length > 2000 || newText.length > 2000;
  const oldTokens = tooLong ? [] : tokenize(oldText);
  const newTokens = tooLong ? [] : tokenize(newText);
  if (tooLong || oldTokens.length * newTokens.length > 250_000) {
    appendPart(oldParts, oldText, true);
    appendPart(newParts, newText, true);
    return { oldParts, newParts };
  }

  const width = newTokens.length + 1;
  const lengths = new Uint16Array((oldTokens.length + 1) * width);
  for (let oldIndex = oldTokens.length - 1; oldIndex >= 0; oldIndex--) {
    for (let newIndex = newTokens.length - 1; newIndex >= 0; newIndex--) {
      const index = oldIndex * width + newIndex;
      lengths[index] = oldTokens[oldIndex] === newTokens[newIndex]
        ? lengths[index + width + 1]! + 1
        : Math.max(lengths[index + width]!, lengths[index + 1]!);
    }
  }

  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldTokens.length && newIndex < newTokens.length) {
    const oldToken = oldTokens[oldIndex]!;
    const newToken = newTokens[newIndex]!;
    const index = oldIndex * width + newIndex;
    if (oldToken === newToken) {
      appendPart(oldParts, oldToken, false);
      appendPart(newParts, newToken, false);
      oldIndex++;
      newIndex++;
    } else if (lengths[index + width]! >= lengths[index + 1]!) {
      appendPart(oldParts, oldToken, true);
      oldIndex++;
    } else {
      appendPart(newParts, newToken, true);
      newIndex++;
    }
  }
  appendPart(oldParts, oldTokens.slice(oldIndex).join(""), true);
  appendPart(newParts, newTokens.slice(newIndex).join(""), true);
  return { oldParts, newParts };
}

function sameLine(patchLine: string | undefined, fileLine: string | undefined): boolean {
  return patchLine !== undefined && fileLine !== undefined &&
    (patchLine === fileLine || patchLine.replace(GIT_WHITESPACE, "") === fileLine.replace(GIT_WHITESPACE, ""));
}

type DiffOptions = { hideWhitespace?: boolean };

function* splitRowRuns(hunk: DiffHunk, opts?: DiffOptions): Generator<SplitRow[]> {
  let index = 0;
  while (index < hunk.lines.length) {
    const line = hunk.lines[index]!;
    if (line.kind === "context") {
      yield [{ left: line, right: line }];
      index++;
      continue;
    }

    const delStart = index;
    while (hunk.lines[index]?.kind === "del") index++;
    const addStart = index;
    while (hunk.lines[index]?.kind === "add") index++;
    const delCount = addStart - delStart;
    const addCount = index - addStart;
    const rows: SplitRow[] = [];
    for (let offset = 0; offset < Math.max(delCount, addCount); offset++) {
      const left = offset < delCount ? hunk.lines[delStart + offset]! : null;
      const right = offset < addCount ? hunk.lines[addStart + offset]! : null;
      if (!left || !right) {
        rows.push({ left, right });
      } else if (opts?.hideWhitespace && sameLine(left.text, right.text)) {
        const oldNo = left.oldLineNo!;
        const newNo = right.newLineNo!;
        rows.push({ left: contextLine(left.text, oldNo, newNo), right: contextLine(right.text, oldNo, newNo) });
      } else {
        const { oldParts, newParts } = computeWordDiff(left.text, right.text);
        rows.push({ left, right, leftParts: oldParts, rightParts: newParts });
      }
    }
    yield rows;
  }
}

export function buildSplitRows(hunk: DiffHunk, opts?: DiffOptions): SplitRow[] {
  return Array.from(splitRowRuns(hunk, opts)).flat();
}

type UnifiedLine = DiffLine & { parts?: WordDiffPart[] };

export function filterUnifiedLines(hunk: DiffHunk, opts?: DiffOptions): UnifiedLine[] {
  const lines: UnifiedLine[] = [];
  for (const rows of splitRowRuns(hunk, opts)) {
    let additions: UnifiedLine[] = [];
    for (const { left, right, leftParts, rightParts } of rows) {
      if (right?.kind === "context") {
        for (const line of additions) lines.push(line);
        additions = [];
        lines.push(right);
        continue;
      }
      if (left) lines.push(leftParts ? { ...left, parts: leftParts } : left);
      if (right) additions.push(rightParts ? { ...right, parts: rightParts } : right);
    }
    for (const line of additions) lines.push(line);
  }
  return lines;
}

function splitLines(contents: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let end = contents.indexOf("\n"); end !== -1; end = contents.indexOf("\n", start)) {
    lines.push(contents.slice(start, end + 1));
    start = end + 1;
  }
  if (start < contents.length) lines.push(contents.slice(start));
  return lines;
}

// A zero-length range starts after its recorded line, including line 0 before the file.
function hunkSideEnd(start: number, count: number): number {
  return start - (count === 0 ? 0 : 1) + count;
}

function hunkSideMatches(
  patchLines: readonly DiffLine[],
  fileLines: readonly string[],
  start: number,
  count: number,
  oppositeKind: "add" | "del",
): boolean {
  let index = hunkSideEnd(start, count) - count;
  const end = index + count;
  if (index < 0 || end > fileLines.length) return false;
  for (const line of patchLines) {
    if (line.kind === oppositeKind) continue;
    if (index === end || !sameLine(line.text, fileLines[index++])) return false;
  }
  return index === end;
}

export function reproducesPatch(file: ParsedDiffFile, oldContents: string, newContents: string): boolean {
  const lastHunk = file.hunks.at(-1);
  if (!lastHunk) return true;
  const oldLines = splitLines(oldContents);
  const newLines = splitLines(newContents);
  return file.hunks.every((hunk) =>
    hunkSideMatches(hunk.lines, oldLines, hunk.oldStart, hunk.oldCount, "add") &&
    hunkSideMatches(hunk.lines, newLines, hunk.newStart, hunk.newCount, "del")
  ) && oldLines.length - hunkSideEnd(lastHunk.oldStart, lastHunk.oldCount) ===
    newLines.length - hunkSideEnd(lastHunk.newStart, lastHunk.newCount);
}

/** Expands from the start of the gap before the indexed hunk, or the tail after the last hunk. */
export function expandHunkGap(
  file: ParsedDiffFile,
  oldContents: string,
  newContents: string,
  gapIndex: number,
  count = 20,
): { lines: DiffLine[]; remaining: number } {
  const lines: DiffLine[] = [];
  if (file.binary || !Number.isInteger(gapIndex) || gapIndex < 0 || gapIndex > file.hunks.length) {
    return { lines, remaining: 0 };
  }

  const oldLines = splitLines(oldContents);
  const newLines = splitLines(newContents);
  const previous = file.hunks[gapIndex - 1];
  const next = file.hunks[gapIndex];
  const oldStart = previous ? hunkSideEnd(previous.oldStart, previous.oldCount) : 0;
  const newStart = previous ? hunkSideEnd(previous.newStart, previous.newCount) : 0;
  const oldEnd = next ? hunkSideEnd(next.oldStart, next.oldCount) - next.oldCount : oldLines.length;
  const newEnd = next ? hunkSideEnd(next.newStart, next.newCount) - next.newCount : newLines.length;
  const gapSize = oldEnd - oldStart;
  if (gapSize <= 0 || gapSize !== newEnd - newStart || oldStart < 0 || newStart < 0 ||
    oldEnd > oldLines.length || newEnd > newLines.length) {
    return { lines, remaining: 0 };
  }

  const limit = Math.min(gapSize, Math.max(0, Math.floor(count) || 0));
  for (let offset = 0; offset < limit; offset++) {
    const oldIndex = oldStart + offset;
    const newIndex = newStart + offset;
    const text = newLines[newIndex]!.replace(/\r?\n$/, "");
    if (!sameLine(oldLines[oldIndex], text)) return { lines: [], remaining: 0 };
    lines.push(contextLine(text, oldIndex + 1, newIndex + 1));
  }
  return { lines, remaining: gapSize - lines.length };
}

export function isOversizedLine(text: string): boolean {
  return text.length > 100_000;
}

export function groupFilesByDir(files: readonly ParsedDiffFile[]): DiffFileGroup[] {
  const groups = new Map<string, DiffFileGroup>();
  for (const file of files) {
    const separator = file.path.lastIndexOf("/");
    const dir = separator < 0 ? "" : file.path.slice(0, separator);
    let group = groups.get(dir);
    if (!group) {
      group = { dir, files: [] };
      groups.set(dir, group);
    }
    group.files.push(file);
  }
  return [...groups.values()];
}
