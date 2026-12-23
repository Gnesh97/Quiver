import fs from "node:fs";
import path from "node:path";

export interface JsonlLogEntry {
  ts: string;
  stream: "stdout" | "stderr";
  line: string;
}

export class JsonlLogWriter {
  private readonly fd: number;
  private offset: number;

  constructor(readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.fd = fs.openSync(filePath, "a");
    this.offset = fs.fstatSync(this.fd).size;
  }

  append(entry: JsonlLogEntry): { offset: number; length: number } {
    const buf = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
    const offset = this.offset;
    fs.writeSync(this.fd, buf);
    this.offset += buf.byteLength;
    return { offset, length: buf.byteLength };
  }

  close(): void {
    fs.closeSync(this.fd);
  }
}

const MAX_LOG_READ_BYTES = 4 * 1024 * 1024;

export function readRunLogs(filePath: string, fromOffset = 0): JsonlLogEntry[] {
  if (!fs.existsSync(filePath)) return [];
  const fd = fs.openSync(filePath, "r");
  let text = "";
  try {
    const fileSize = fs.fstatSync(fd).size;
    const start = Math.max(0, Math.min(fromOffset, fileSize));
    const remaining = fileSize - start;
    if (remaining <= 0) return [];
    const readLen = Math.min(remaining, MAX_LOG_READ_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const entries: JsonlLogEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as JsonlLogEntry);
    } catch {
      // Ignore partial trailing line during active write
    }
  }
  return entries;
}
