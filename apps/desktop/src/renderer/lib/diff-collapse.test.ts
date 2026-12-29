import { describe, expect, it } from "vitest";
import type { ChangedFileKind } from "./changed-file-kind";
import {
  areAllDiffFilesCollapsed,
  autoCollapsedReason,
  defaultCollapsedKeys,
  toggleAllDiffFiles,
  withNewFilesFolded,
} from "./diff-collapse";

describe("bulk folding", () => {
  it("requires at least one file and checks only the requested keys", () => {
    const collapsed = new Set(["one", "hidden"]);
    expect(areAllDiffFilesCollapsed([], collapsed)).toBe(false);
    expect(areAllDiffFilesCollapsed(["one"], collapsed)).toBe(true);
    expect(areAllDiffFilesCollapsed(["one", "two"], collapsed)).toBe(false);
  });

  it("toggles visible files while preserving hidden folds and the input set", () => {
    const initial = new Set(["one", "hidden"]);
    const keys = ["one", "two"];
    const folded = toggleAllDiffFiles(keys, initial);
    expect(folded).toEqual(new Set(["one", "two", "hidden"]));
    expect(toggleAllDiffFiles(keys, folded)).toEqual(new Set(["hidden"]));
    expect(toggleAllDiffFiles([], initial)).toEqual(initial);
    expect(initial).toEqual(new Set(["one", "hidden"]));
  });
});

describe("withNewFilesFolded", () => {
  const defaults = new Set(["known-open", "new"]);

  it("uses the defaults before a user's first fold change", () => {
    expect(withNewFilesFolded(undefined, new Set(["known-open"]), defaults)).toBe(defaults);
  });

  it("folds newly seen defaults and preserves existing user choices", () => {
    const stored = new Set(["known-folded", "hidden-folded"]);
    const known = new Set(["known-open", "known-folded"]);
    expect(withNewFilesFolded(stored, known, defaults)).toEqual(
      new Set(["known-folded", "hidden-folded", "new"]),
    );
    expect(stored).toEqual(new Set(["known-folded", "hidden-folded"]));
    expect(withNewFilesFolded(stored, new Set(defaults), defaults)).toBe(stored);
  });

  it("treats all default keys as newly seen when there is no history", () => {
    expect(withNewFilesFolded(new Set(["manual"]), undefined, defaults)).toEqual(
      new Set(["manual", ...defaults]),
    );
  });
});

describe("automatic folding", () => {
  const files = [
    { key: "generated", path: "pnpm-lock.yaml", kind: "generated", additions: 1000, deletions: 10 },
    { key: "snapshot", path: "tests/view.SNAP", kind: "mocks", additions: 1, deletions: 0 },
    { key: "large", path: "source.ts", kind: "code", additions: 600, deletions: 400 },
    { key: "small", path: "source.test.ts", kind: "tests", additions: 600, deletions: 399 },
  ] satisfies Array<{
    key: string; path: string; kind: ChangedFileKind; additions: number; deletions: number;
  }>;

  it("gives generated files and snapshots priority over size", () => {
    expect(files.map(autoCollapsedReason)).toEqual(["generated", "generated", "large", null]);
  });

  it("uses file keys for the default fold set", () => {
    expect(defaultCollapsedKeys(files)).toEqual(new Set(["generated", "snapshot", "large"]));
    expect(defaultCollapsedKeys([])).toEqual(new Set());
  });
});
