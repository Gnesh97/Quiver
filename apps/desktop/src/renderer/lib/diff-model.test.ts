import { describe, expect, it } from "vitest";
import {
  buildSplitRows,
  computeWordDiff,
  expandHunkGap,
  filterUnifiedLines,
  groupFilesByDir,
  isOversizedLine,
  parseUnifiedDiff,
  reproducesPatch,
} from "./diff-model";

describe("parseUnifiedDiff", () => {
  it("parses multiple hunks and files with independent counters and original patch lines", () => {
    const diff = [
      "diff --git a/src/view.test.ts b/src/view.test.ts",
      "index 0000000..1111111 100644",
      "--- a/src/view.test.ts",
      "+++ b/src/view.test.ts",
      "@@ -10,3 +11,4 @@ function render()",
      " const header = 1;",
      "--- previous",
      "+++ current",
      "+ ",
      " return;",
      "@@ -30 +32 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\ No newline at end of file",
      "diff --git a/docs/guide.md b/docs/guide.md",
      "@@ -1 +1 @@",
      "-intro",
      "+guide",
    ].join("\r\n");
    const files = parseUnifiedDiff(diff);
    expect(files).toHaveLength(2);
    expect(files[0]).toEqual({
      key: "src/view.test.ts", oldPath: "src/view.test.ts", path: "src/view.test.ts",
      status: "M", kind: "tests", binary: false, additions: 3, deletions: 2,
      hunks: [
        {
          header: "@@ -10,3 +11,4 @@ function render()",
          oldStart: 10, oldCount: 3, newStart: 11, newCount: 4,
          lines: [
            { kind: "context", oldLineNo: 10, newLineNo: 11, text: "const header = 1;", rawLine: " const header = 1;" },
            { kind: "del", oldLineNo: 11, newLineNo: null, text: "-- previous", rawLine: "--- previous" },
            { kind: "add", oldLineNo: null, newLineNo: 12, text: "++ current", rawLine: "+++ current" },
            { kind: "add", oldLineNo: null, newLineNo: 13, text: " ", rawLine: "+ " },
            { kind: "context", oldLineNo: 12, newLineNo: 14, text: "return;", rawLine: " return;" },
          ],
        },
        {
          header: "@@ -30 +32 @@", oldStart: 30, oldCount: 1, newStart: 32, newCount: 1,
          lines: [
            { kind: "del", oldLineNo: 30, newLineNo: null, text: "old", rawLine: "-old" },
            { kind: "add", oldLineNo: null, newLineNo: 32, text: "new", rawLine: "+new" },
          ],
        },
      ],
    });
    expect(files[1]).toMatchObject({ path: "docs/guide.md", kind: "docs", additions: 1, deletions: 1 });
  });

  it("handles added and deleted files with zero-length sides and repository paths", () => {
    const files = parseUnifiedDiff([
      "diff --git a/create.md b/create.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/create.md",
      "@@ -0,0 +1 @@",
      "+new",
      "diff --git a/remove.ts b/remove.ts",
      "deleted file mode 100644",
      "--- a/remove.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-old",
      "diff --git a/empty b/empty",
      "new file mode 100644",
    ].join("\n"));
    expect(files).toHaveLength(3);
    expect(files[0]).toMatchObject({
      key: "create.md", path: "create.md", oldPath: "create.md", status: "A", additions: 1, deletions: 0,
      hunks: [{ oldStart: 0, oldCount: 0, lines: [{ oldLineNo: null, newLineNo: 1 }] }],
    });
    expect(files[1]).toMatchObject({
      key: "remove.ts", path: "remove.ts", oldPath: "remove.ts", status: "D", additions: 0, deletions: 1,
      hunks: [{ newStart: 0, newCount: 0, lines: [{ oldLineNo: 1, newLineNo: null }] }],
    });
    expect(files[2]).toMatchObject({ path: "empty", status: "A", hunks: [] });
    expect(reproducesPatch(files[0]!, "", "new\n")).toBe(true);
    expect(reproducesPatch(files[1]!, "old", "")).toBe(true);
  });

  it("decodes Git-quoted paths and handles renames and mode changes with spaces", () => {
    const files = parseUnifiedDiff([
      "diff --git a/old guide.txt b/docs/new guide.md",
      "similarity index 100%",
      "rename from old guide.txt",
      "rename to docs/new guide.md",
      'diff --git "a/\\303\\251t\\tude.ts" "b/\\303\\251t\\tude.ts"',
      '--- "a/\\303\\251t\\tude.ts"',
      '+++ "b/\\303\\251t\\tude.ts"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/a b/c d b/a b/c d",
      "old mode 100644",
      "new mode 100755",
    ].join("\n"));
    expect(files).toHaveLength(3);
    expect(files[0]).toMatchObject({
      key: "docs/new guide.md", path: "docs/new guide.md", oldPath: "old guide.txt",
      status: "R", kind: "docs", hunks: [],
    });
    expect(files[1]).toMatchObject({ path: "ét\tude.ts", oldPath: "ét\tude.ts", status: "M", additions: 1 });
    expect(files[2]).toMatchObject({ path: "a b/c d", oldPath: "a b/c d", status: "M", hunks: [] });
  });

  it("marks binary files in both Git formats without counting payload lines", () => {
    const files = parseUnifiedDiff([
      "diff --git a/media/one.png b/media/one.png",
      "Binary files a/media/one.png and b/media/one.png differ",
      "diff --git a/media/two.png b/media/two.png",
      "new file mode 100644",
      "GIT binary patch",
      "literal 42",
      "+opaque",
    ].join("\n"));
    expect(files.map(({ path, status, binary, additions, deletions, hunks }) =>
      ({ path, status, binary, additions, deletions, hunks })
    )).toEqual([
      { path: "media/one.png", status: "M", binary: true, additions: 0, deletions: 0, hunks: [] },
      { path: "media/two.png", status: "A", binary: true, additions: 0, deletions: 0, hunks: [] },
    ]);
    expect(expandHunkGap(files[0]!, "same", "same", 0)).toEqual({ lines: [], remaining: 0 });
  });

  it("accepts plain unified file headers and ignores text outside files", () => {
    expect(parseUnifiedDiff("mail preamble\n\n")).toEqual([]);
    const files = parseUnifiedDiff([
      "mail preamble",
      "--- a/first name.txt\t2026-01-01",
      "+++ b/first name.txt\t2026-01-02",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "--- /dev/null",
      "+++ b/second.ts",
      "@@ -0,0 +1 @@",
      "+new",
    ].join("\n"));
    expect(files.map(({ path, status }) => ({ path, status }))).toEqual([
      { path: "first name.txt", status: "M" },
      { path: "second.ts", status: "A" },
    ]);
  });
});

describe("computeWordDiff", () => {
  it("keeps common word, whitespace and punctuation tokens around a Unicode replacement", () => {
    expect(computeWordDiff("return café(1);", "return çay(1);")).toEqual({
      oldParts: [
        { text: "return ", changed: false }, { text: "café", changed: true }, { text: "(1);", changed: false },
      ],
      newParts: [
        { text: "return ", changed: false }, { text: "çay", changed: true }, { text: "(1);", changed: false },
      ],
    });
  });

  it("finds a longest sequence across insertions and deletions", () => {
    expect(computeWordDiff("a+b+c", "b+c+d")).toEqual({
      oldParts: [{ text: "a+", changed: true }, { text: "b+c", changed: false }],
      newParts: [{ text: "b+c", changed: false }, { text: "+d", changed: true }],
    });
  });

  it("handles empty, equal and wholly replaced lines", () => {
    expect(computeWordDiff("", "")).toEqual({ oldParts: [], newParts: [] });
    expect(computeWordDiff("", "new")).toEqual({ oldParts: [], newParts: [{ text: "new", changed: true }] });
    expect(computeWordDiff("same!", "same!")).toEqual({
      oldParts: [{ text: "same!", changed: false }], newParts: [{ text: "same!", changed: false }],
    });
    expect(computeWordDiff("one", "two")).toEqual({
      oldParts: [{ text: "one", changed: true }], newParts: [{ text: "two", changed: true }],
    });
  });

  it("applies both work limits at their exact boundaries", () => {
    const word = "a".repeat(1998);
    expect(computeWordDiff(word + " b", "a b").oldParts).toEqual([
      { text: word, changed: true }, { text: " b", changed: false },
    ]);
    expect(computeWordDiff(word + " bb", "a bb")).toEqual({
      oldParts: [{ text: word + " bb", changed: true }], newParts: [{ text: "a bb", changed: true }],
    });
    const oldText = ".!".repeat(250);
    const newText = ".?".repeat(250);
    expect(computeWordDiff(oldText, newText).oldParts[0]).toEqual({ text: ".", changed: false });
    expect(computeWordDiff(oldText, newText + "?")).toEqual({
      oldParts: [{ text: oldText, changed: true }], newParts: [{ text: newText + "?", changed: true }],
    });
  });
});

describe("diff rows", () => {
  const hunk = parseUnifiedDiff([
    "diff --git a/sample.ts b/sample.ts",
    "@@ -2,4 +5,5 @@",
    " start",
    "-  unchanged()",
    "-return old;",
    "+\tunchanged() ",
    "+return fresh;",
    "+extra();",
    " end",
  ].join("\n"))[0]!.hunks[0]!;

  it("pairs a consecutive change run and leaves surplus lines on their own side", () => {
    const rows = buildSplitRows(hunk);
    expect(rows.map(({ left, right }) => [left?.kind ?? null, right?.kind ?? null])).toEqual([
      ["context", "context"], ["del", "add"], ["del", "add"], [null, "add"], ["context", "context"],
    ]);
    expect(rows[2]?.leftParts).toContainEqual({ text: "old", changed: true });
    expect(rows[2]?.rightParts).toContainEqual({ text: "fresh", changed: true });
    expect(rows[3]?.rightParts).toBeUndefined();
    expect(filterUnifiedLines(hunk).map((line) => line.rawLine)).toEqual(hunk.lines.map((line) => line.rawLine));
    expect(filterUnifiedLines(hunk)[2]?.parts).toContainEqual({ text: "old", changed: true });
  });

  it("turns whitespace-only pairs into context with the original line numbers", () => {
    const rows = buildSplitRows(hunk, { hideWhitespace: true });
    expect(rows[1]).toEqual({
      left: { kind: "context", oldLineNo: 3, newLineNo: 6, text: "  unchanged()", rawLine: "   unchanged()" },
      right: { kind: "context", oldLineNo: 3, newLineNo: 6, text: "\tunchanged() ", rawLine: " \tunchanged() " },
    });
    const unified = filterUnifiedLines(hunk, { hideWhitespace: true });
    expect(unified.map((line) => line.rawLine)).toEqual([
      " start", " \tunchanged() ", "-return old;", "+return fresh;", "+extra();", " end",
    ]);
    expect(unified[1]).toEqual(rows[1]?.right);
    expect(hunk.lines[1]?.kind).toBe("del");
  });

  it("keeps standalone deletions visible and accepts empty hunks", () => {
    const deletion = { ...hunk, lines: [hunk.lines[2]!] };
    const empty = { ...hunk, lines: [] };
    expect(buildSplitRows(deletion)).toEqual([{ left: hunk.lines[2], right: null }]);
    expect(filterUnifiedLines(deletion, { hideWhitespace: true })).toEqual(deletion.lines);
    expect(buildSplitRows(empty)).toEqual([]);
    expect(filterUnifiedLines(empty)).toEqual([]);
  });

  it("preserves unified patch order across consecutive change runs", () => {
    const [file] = parseUnifiedDiff("diff --git a/a b/a\n@@ -1 +1,2 @@\n+prepend\n-old\n+new");
    const interleaved = file!.hunks[0]!;
    expect(filterUnifiedLines(interleaved).map((line) => line.rawLine)).toEqual(["+prepend", "-old", "+new"]);
  });
});

describe("patch verification and gap expansion", () => {
  const file = parseUnifiedDiff([
    "diff --git a/sample.ts b/sample.ts",
    "@@ -2,0 +3 @@",
    "+inserted",
    "@@ -6 +7 @@",
    "-before",
    "+after",
  ].join("\n"))[0]!;
  const oldContents = "one\n two\nthree\nfour\nfive\n before \ntail";
  const newContents = "one\r\ntwo\r\ninserted\r\nthree\r\nfour\r\nfive\r\nafter\r\ntail";

  it("matches each hunk at its coordinates while ignoring whitespace and line endings", () => {
    expect(reproducesPatch(file, oldContents, newContents)).toBe(true);
    expect(reproducesPatch(file, oldContents, newContents.replace("after", "different"))).toBe(false);
    expect(reproducesPatch(file, oldContents, "extra\n" + newContents)).toBe(false);
    expect(reproducesPatch(file, oldContents, newContents + "\nextra\n")).toBe(false);
    expect(reproducesPatch({ ...file, hunks: [] }, "", "")).toBe(true);
    expect(reproducesPatch(file, oldContents, "")).toBe(false);
  });

  it("matches context lines on both sides even if their whitespace differs", () => {
    const [withContext] = parseUnifiedDiff("diff --git a/a b/a\n@@ -1,2 +1,2 @@\n context\n-old\n+new");
    expect(reproducesPatch(withContext!, " context\nold", "context \nnew")).toBe(true);
    expect(reproducesPatch(withContext!, " context\nold", "different\nnew")).toBe(false);
  });

  it("treats unprefixed blank context lines as empty context so anchors stay aligned", () => {
    const patch = ["diff --git a/a b/a", "@@ -6,3 +6,3 @@", " six", "", "-old", "+new"].join("\n");
    const [parsed] = parseUnifiedDiff(patch);
    expect(parsed?.hunks[0]?.lines.map((l) => [l.kind, l.oldLineNo, l.newLineNo, l.text])).toEqual([
      ["context", 6, 6, "six"],
      ["context", 7, 7, ""],
      ["del", 8, null, "old"],
      ["add", null, 8, "new"]
    ]);
    const prefix = "1\n2\n3\n4\n5\nsix\n\n";
    expect(reproducesPatch(parsed!, prefix + "old\n", prefix + "new\n")).toBe(true);
  });

  it("expands leading, inter-hunk and trailing gaps with aligned coordinates", () => {
    expect(expandHunkGap(file, oldContents, newContents, 0, 1)).toEqual({
      lines: [{ kind: "context", oldLineNo: 1, newLineNo: 1, text: "one", rawLine: " one" }], remaining: 1,
    });
    expect(expandHunkGap(file, oldContents, newContents, 1, 2)).toEqual({
      lines: [
        { kind: "context", oldLineNo: 3, newLineNo: 4, text: "three", rawLine: " three" },
        { kind: "context", oldLineNo: 4, newLineNo: 5, text: "four", rawLine: " four" },
      ],
      remaining: 1,
    });
    expect(expandHunkGap(file, oldContents, newContents, 2)).toEqual({
      lines: [{ kind: "context", oldLineNo: 7, newLineNo: 8, text: "tail", rawLine: " tail" }], remaining: 0,
    });
  });

  it("uses the zero-length new side as an anchor after deletions", () => {
    const [deletion] = parseUnifiedDiff("diff --git a/a b/a\n@@ -2 +1,0 @@\n-removed");
    expect(expandHunkGap(deletion!, "one\nremoved\nthree", "one\nthree", 1)).toEqual({
      lines: [{ kind: "context", oldLineNo: 3, newLineNo: 2, text: "three", rawLine: " three" }],
      remaining: 0,
    });
  });

  it("defaults to 20 lines and handles zero requests, invalid gaps and stale context", () => {
    const contents = Array.from({ length: 25 }, (_, index) => String(index + 1)).join("\n");
    const expanded = expandHunkGap({ ...file, hunks: [] }, contents, contents, 0);
    expect(expanded.lines).toHaveLength(20);
    expect(expanded.lines.at(-1)).toMatchObject({ oldLineNo: 20, newLineNo: 20, text: "20" });
    expect(expanded.remaining).toBe(5);
    expect(expandHunkGap(file, oldContents, newContents, 1, 0)).toEqual({ lines: [], remaining: 3 });
    expect(expandHunkGap(file, oldContents, newContents, 3)).toEqual({ lines: [], remaining: 0 });
    expect(expandHunkGap(file, oldContents, newContents.replace("three", "different"), 1)).toEqual({
      lines: [], remaining: 0,
    });
  });
});

describe("file and line helpers", () => {
  it("flags lines strictly above the size cutoff", () => {
    expect(isOversizedLine("x".repeat(100_000))).toBe(false);
    expect(isOversizedLine("x".repeat(100_001))).toBe(true);
  });

  it("groups by the full destination directory in encounter order, including root", () => {
    const files = parseUnifiedDiff([
      "diff --git a/README.md b/README.md",
      "diff --git a/src/nested/a.ts b/src/nested/a.ts",
      "diff --git a/src/b.ts b/src/b.ts",
      "diff --git a/old/c.ts b/src/nested/c.ts",
      "rename from old/c.ts",
      "rename to src/nested/c.ts",
    ].join("\n"));
    expect(groupFilesByDir(files)).toEqual([
      { dir: "", files: [files[0]] },
      { dir: "src/nested", files: [files[1], files[3]] },
      { dir: "src", files: [files[2]] },
    ]);
    expect(groupFilesByDir([])).toEqual([]);
  });
});
