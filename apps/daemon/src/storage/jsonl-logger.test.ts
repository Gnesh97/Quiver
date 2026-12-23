import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlLogWriter, readRunLogs, readRunLogsWithOffsets } from "./jsonl-logger.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("JsonlLogWriter", () => {
  it("writes NDJSON lines with exact byte offsets and reads back from offset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-log-"));
    tmpDirs.push(dir);
    const logPath = path.join(dir, "runs", "run_1.jsonl");

    const writer = new JsonlLogWriter(logPath);
    const first = writer.append({ ts: "2026-12-23T19:00:00.000Z", stream: "stdout", line: "Türkçe 🚀" });
    const second = writer.append({ ts: "2026-12-23T19:00:01.000Z", stream: "stderr", line: "line 2" });
    writer.close();

    expect(first.offset).toBe(0);
    expect(first.length).toBe(Buffer.byteLength(JSON.stringify({ ts: "2026-12-23T19:00:00.000Z", stream: "stdout", line: "Türkçe 🚀" }) + "\n", "utf8"));
    expect(second.offset).toBe(first.length);

    expect(readRunLogs(logPath)).toHaveLength(2);
    const tail = readRunLogs(logPath, second.offset);
    expect(tail).toHaveLength(1);
    expect(tail[0]?.line).toBe("line 2");

    const reopened = new JsonlLogWriter(logPath);
    const third = reopened.append({ ts: "2026-12-23T19:00:02.000Z", stream: "stdout", line: "line 3" });
    reopened.close();

    expect(third.offset).toBe(second.offset + second.length);
    expect(fs.statSync(logPath).size).toBe(third.offset + third.length);
    fs.appendFileSync(logPath, '{"ts":');
    expect(readRunLogs(logPath, third.offset).map((entry) => entry.line)).toEqual(["line 3"]);
    expect(readRunLogs(path.join(dir, "missing.jsonl"))).toEqual([]);
  });

  it("returns exact UTF-8 byte offsets and leaves incomplete trailing lines for the next read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-log-off-"));
    tmpDirs.push(dir);
    const logPath = path.join(dir, "run.jsonl");

    const writer = new JsonlLogWriter(logPath);
    const a = writer.append({ ts: "2026-12-23T19:00:00.000Z", stream: "stdout", line: "merhaba 🚀" });
    const b = writer.append({ ts: "2026-12-23T19:00:01.000Z", stream: "stderr", line: "üçüncü" });
    writer.close();

    const full = readRunLogsWithOffsets(logPath, 0);
    expect(full.entries.map((e) => e.offset)).toEqual([a.offset, b.offset]);
    expect(full.nextOffset).toBe(a.length + b.length);

    const tail = readRunLogsWithOffsets(logPath, b.offset);
    expect(tail.entries).toHaveLength(1);
    expect(tail.entries[0]?.offset).toBe(b.offset);
    expect(tail.entries[0]?.line).toBe("üçüncü");
    expect(tail.nextOffset).toBe(full.nextOffset);

    const next = JSON.stringify({ ts: "2026-12-23T19:00:02.000Z", stream: "stdout", line: "devam" });
    fs.appendFileSync(logPath, `corrupted\n${next}`);
    const partial = readRunLogsWithOffsets(logPath, tail.nextOffset);
    expect(partial).toEqual({ entries: [], nextOffset: tail.nextOffset + Buffer.byteLength("corrupted\n") });
    fs.appendFileSync(logPath, "\n");
    const resumed = readRunLogsWithOffsets(logPath, partial.nextOffset);
    expect(resumed.entries).toEqual([{ ...JSON.parse(next), offset: partial.nextOffset }]);
    expect(resumed.nextOffset).toBe(fs.statSync(logPath).size);
    expect(readRunLogsWithOffsets(path.join(dir, "missing.jsonl"), 10)).toEqual({ entries: [], nextOffset: 10 });
  });

  it("skips a single line larger than 4 MB without stalling nextOffset", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-log-big-"));
    tmpDirs.push(dir);
    const logPath = path.join(dir, "big.jsonl");

    const huge = JSON.stringify({ ts: "2026-12-23T19:00:00.000Z", stream: "stdout", line: "x".repeat(4 * 1024 * 1024 + 100) });
    const small = JSON.stringify({ ts: "2026-12-23T19:00:01.000Z", stream: "stdout", line: "after-huge" });
    fs.writeFileSync(logPath, `${huge}\n${small}\n`, "utf8");

    const first = readRunLogsWithOffsets(logPath, 0);
    expect(first.entries).toEqual([]);
    expect(first.nextOffset).toBe(Buffer.byteLength(`${huge}\n`, "utf8"));

    const second = readRunLogsWithOffsets(logPath, first.nextOffset);
    expect(second.entries.map((e) => e.line)).toEqual(["after-huge"]);
    expect(second.nextOffset).toBe(fs.statSync(logPath).size);
  });
});
