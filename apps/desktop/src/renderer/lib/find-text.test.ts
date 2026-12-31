import { describe, expect, it } from "vitest";
import { matchBlocks, matchOffsets } from "./find-text";

describe("matchOffsets", () => {
  it("folds Turkish I variants without shifting offsets", () => {
    expect(matchOffsets(["İstanbul"], "istanbul")).toEqual([
      { start: { chunk: 0, offset: 0 }, end: { chunk: 0, offset: 8 } },
    ]);
    expect(matchOffsets(["Iı"], "İi")).toHaveLength(1);
  });

  it("matches across text nodes", () => {
    expect(matchOffsets(["ab", "cd"], "bc")).toEqual([
      { start: { chunk: 0, offset: 1 }, end: { chunk: 1, offset: 1 } },
    ]);
  });

  it("keeps UTF-16 offsets at exact boundaries and skips empty nodes", () => {
    expect(matchOffsets(["😀a", "", "A"], "a")).toEqual([
      { start: { chunk: 0, offset: 2 }, end: { chunk: 0, offset: 3 } },
      { start: { chunk: 2, offset: 0 }, end: { chunk: 2, offset: 1 } },
    ]);
  });

  it("returns no matches for an empty query", () => {
    expect(matchOffsets(["abc"], "")).toEqual([]);
  });

  it("does not match across blocks", () => {
    expect(matchBlocks(["Copy ", "reply", "Next"], [1, 1, 2], "replynext")).toEqual([]);
    expect(matchBlocks(["Copy ", "reply", "Next"], [1, 1, 2], "copy reply")).toHaveLength(1);
    expect(matchBlocks(["a", "next"], [1, 2], "next")[0]!.start).toEqual({ chunk: 1, offset: 0 });
  });
});
