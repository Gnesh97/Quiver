import { describe, expect, it } from "vitest";
import { approvalTextParts } from "./approval-text";

describe("approvalTextParts", () => {
  it("names control, ANSI, bidi override, and zero-width characters", () => {
    const scan = approvalTextParts("echo ok\r\u001B[31m\u202E\u200B!");
    expect(scan.hiddenLength).toBe(0);
    expect(scan.parts).toEqual([
      { text: "echo ok" },
      { text: "\\r\\e", named: true },
      { text: "[31m" },
      { text: "U+202EU+200B", named: true },
      { text: "!" }
    ]);
  });

  it("keeps ordinary tabs, newlines, and emoji ZWJ sequences intact", () => {
    const text = "line 1\n\t👩\u200D💻 done";
    const scan = approvalTextParts(text);
    expect(scan.hiddenLength).toBe(0);
    expect(scan.parts).toEqual([{ text }]);
  });

  it("cuts long text in the middle and preserves the tail", () => {
    const text = `START_${"x".repeat(40)}_END`;
    const scan = approvalTextParts(text, { length: 14, namedRuns: 10, tailLength: 6, tailNamedRuns: 5 });
    expect(scan.hiddenLength).toBeGreaterThan(0);
    expect(scan.parts.map((p) => p.text).join("")).toBe("START_xx");
    expect(scan.tail.map((p) => p.text).join("")).toBe("xx_END");
  });
});
