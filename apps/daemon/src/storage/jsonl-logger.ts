import fs from "node:fs";
import path from "node:path";

export interface JsonlLogEntry {
  ts: string;
  stream: "stdout" | "stderr";
  line: string;
}

export interface OffsetJsonlLogEntry extends JsonlLogEntry {
  offset: number;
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

export function readRunLogsWithOffsets(
  filePath: string,
  fromOffset = 0
): { entries: OffsetJsonlLogEntry[]; nextOffset: number } {
  if (!fs.existsSync(filePath)) return { entries: [], nextOffset: fromOffset };
  const fd = fs.openSync(filePath, "r");
  let buf: Buffer;
  let start = 0;
  try {
    const fileSize = fs.fstatSync(fd).size;
    start = Math.max(0, Math.min(fromOffset, fileSize));
    const remaining = fileSize - start;
    if (remaining <= 0) return { entries: [], nextOffset: start };
    const readLen = Math.min(remaining, MAX_LOG_READ_BYTES);
    buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
    buf = buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
  const entries: OffsetJsonlLogEntry[] = [];
  let cursor = 0;
  while (cursor < buf.byteLength) {
    const nlIndex = buf.indexOf(0x0a, cursor);
    if (nlIndex === -1) break; // Leave incomplete trailing line for next read
    const lineBuf = buf.subarray(cursor, nlIndex);
    const entryOffset = start + cursor;
    cursor = nlIndex + 1;
    const text = lineBuf.toString("utf8").trim();
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as JsonlLogEntry;
      entries.push({ ...parsed, offset: entryOffset });
    } catch {
      // Skip corrupted line without breaking offset cursor
    }
  }
  return { entries, nextOffset: start + cursor };
}

export function readRunLogs(filePath: string, fromOffset = 0): JsonlLogEntry[] {
  return readRunLogsWithOffsets(filePath, fromOffset).entries;
}
