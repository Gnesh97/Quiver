import { describe, expect, it } from "vitest";
import { changedFiles, parseDiffSelection } from "./diff-parse";

const SAMPLE_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  "diff --git a/src/new.ts b/src/new.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/new.ts",
  "@@ -0,0 +1,2 @@",
  "+export const ok = true;",
  "+export const v = 2;"
].join("\n");

describe("parseDiffSelection", () => {
  it("maps selected hunk lines to file path and new-file line numbers", () => {
    expect(parseDiffSelection(SAMPLE_DIFF, 7, 8)).toEqual({
      filePath: "src/a.ts",
      startLine: 11,
      endLine: 12,
      codeSnippet: "+const b = 3;\n+const c = 4;"
    });
  });

  it("maps untracked new-file diffs and ignores metadata headers", () => {
    expect(parseDiffSelection(SAMPLE_DIFF, 14, 15)).toEqual({
      filePath: "src/new.ts",
      startLine: 1,
      endLine: 2,
      codeSnippet: "+export const ok = true;\n+export const v = 2;"
    });
    expect(parseDiffSelection(SAMPLE_DIFF, 1, 4)).toBeNull();
  });

  it("clamps cross-file selection to the first matched file", () => {
    const sel = parseDiffSelection(SAMPLE_DIFF, 8, 14);
    expect(sel?.filePath).toBe("src/a.ts");
    expect(sel?.startLine).toBe(12);
    expect(sel?.endLine).toBe(12);
  });

  it("maps deletions to the current new-file line and accepts reversed ranges", () => {
    expect(parseDiffSelection(SAMPLE_DIFF, 7, 6)).toEqual({
      filePath: "src/a.ts",
      startLine: 11,
      endLine: 11,
      codeSnippet: "-const b = 2;\n+const b = 3;"
    });
  });

  it("ignores no-newline markers and restarts numbering at each hunk", () => {
    const diff = `${SAMPLE_DIFF}\n\\ No newline at end of file\n@@ -5 +8 @@\n-old\n+new`;
    expect(parseDiffSelection(diff, 16, 19)).toEqual({
      filePath: "src/new.ts",
      startLine: 8,
      endLine: 8,
      codeSnippet: "-old\n+new"
    });
  });

  it("keeps hunk lines that look like file headers", () => {
    const diff = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "--- old", "+++ b/new"].join("\n");
    expect(parseDiffSelection(diff, 5, 6)).toEqual({
      filePath: "a.ts",
      startLine: 1,
      endLine: 1,
      codeSnippet: "--- old\n+++ b/new"
    });
  });

  it("limits the snippet to the comment schema's maximum length", () => {
    const diff = `${SAMPLE_DIFF}\n@@ -6,0 +7 @@\n+${"a".repeat(5000)}`;
    expect(parseDiffSelection(diff, 17, 17)?.codeSnippet).toHaveLength(4000);
  });

  it("returns null for empty or out-of-range selections", () => {
    expect(parseDiffSelection("", 1, 1)).toBeNull();
    expect(parseDiffSelection(SAMPLE_DIFF, 20, 21)).toBeNull();
  });
});

describe("changedFiles", () => {
  it("counts a rename once and ignores header look-alikes inside hunks", () => {
    const diff = ["diff --git a/old.ts b/new.ts", "rename from old.ts", "rename to new.ts",
      "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1 @@", "+++ b/not-a-file"].join("\n");
    expect(changedFiles(diff)).toEqual(["new.ts", "a.ts"]);
    expect(changedFiles("")).toEqual([]);
  });
});
