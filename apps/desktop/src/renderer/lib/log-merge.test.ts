import { describe, expect, it } from "vitest";
import { mergeOffsetLogs, mergeRunLogs } from "./log-merge.js";

describe("mergeOffsetLogs", () => {
  it("deduplicates overlapping offsets and keeps strict byte-offset order", () => {
    const hydrated = [
      { offset: 0, stream: "stdout", line: "line-1" },
      { offset: 40, stream: "stdout", line: "line-2" }
    ];
    const live = [
      { offset: 40, stream: "stdout", line: "line-2" },
      { offset: 82, stream: "stderr", line: "line-3" }
    ];
    const merged = mergeOffsetLogs(hydrated, live);
    expect(merged.map((m) => m.line)).toEqual(["line-1", "line-2", "line-3"]);
    expect(merged.map((m) => m.offset)).toEqual([0, 40, 82]);
  });

  it("merges late hydration into live logs without dropping later lines", () => {
    const live = [{ offset: 82, stream: "stderr", line: "line-3" }];
    const hydrated = [{ offset: 0, stream: "stdout", line: "line-1" }];
    expect(mergeOffsetLogs(live, hydrated).map((m) => m.offset)).toEqual([0, 82]);
  });
});

describe("mergeRunLogs", () => {
  it("partitions overlapping offset 0 lines across multiple runs without overwriting", () => {
    const first = mergeRunLogs({}, "run_1", [{ offset: 0, stream: "stdout", line: "r1-start" }]);
    const byRun = mergeRunLogs(first, "run_2", [{ offset: 0, stream: "stdout", line: "r2-start" }]);
    expect(byRun.run_1?.map((l) => l.line)).toEqual(["r1-start"]);
    expect(byRun.run_2?.map((l) => l.line)).toEqual(["r2-start"]);
    expect(first.run_2).toBeUndefined();
  });
});
