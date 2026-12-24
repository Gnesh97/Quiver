export interface DiffSelection {
  filePath: string;
  startLine: number;
  endLine: number;
  codeSnippet: string;
}

export function parseDiffSelection(diff: string, fromDocLine: number, toDocLine: number): DiffSelection | null {
  if (!diff) return null;
  const start = Math.max(1, Math.min(fromDocLine, toDocLine));
  const end = Math.max(fromDocLine, toDocLine);
  const lines = diff.split(/\r?\n/);

  let currentFile: string | null = null;
  let newLineNo = 0;
  let inHunk = false;
  let targetFile: string | null = null;
  const matchedLines: Array<{ lineNo: number; text: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const docLine = i + 1;
    const text = lines[i]!;
    if (docLine > end) break;

    if (text.startsWith("diff --git ")) {
      inHunk = false;
      const m = /^diff --git a\/.+ b\/(.+)$/.exec(text);
      currentFile = m?.[1] ?? null;
      continue;
    }
    if (!inHunk && text.startsWith("+++ b/")) {
      currentFile = text.slice(6).trim();
      continue;
    }
    if (text.startsWith("@@ ")) {
      const m = /\+(\d+)(?:,\d+)?/.exec(text);
      newLineNo = m?.[1] ? Number(m[1]) : 1;
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentFile) continue;

    const isDel = text.startsWith("-");
    const isAdd = text.startsWith("+");
    if (!isAdd && !isDel && !text.startsWith(" ")) continue;

    const lineNumber = Math.max(1, newLineNo);
    if (!isDel) newLineNo += 1;

    if (docLine >= start) {
      if (targetFile === null) targetFile = currentFile;
      if (currentFile !== targetFile) break;
      matchedLines.push({ lineNo: lineNumber, text });
    }
  }

  if (!targetFile || matchedLines.length === 0) return null;
  const nums = matchedLines.map((m) => m.lineNo);
  return {
    filePath: targetFile,
    startLine: Math.min(...nums),
    endLine: Math.max(...nums),
    codeSnippet: matchedLines.map((m) => m.text).join("\n").slice(0, 4000)
  };
}

/** The files a unified diff touches, each once. A renamed file counts under its new name. */
export function changedFiles(diff: string): string[] {
  const files = new Set<string>();
  // Only "diff --git" lines name files: inside a hunk "+++" can be content.
  for (const match of diff.matchAll(/^diff --git a\/.+ b\/(.+?)\r?$/gm)) files.add(match[1]!);
  return [...files];
}
