import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlLogWriter, readRunLogs } from "./jsonl-logger.js";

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
});
