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

export function readRunLogs(filePath: string, fromOffset = 0): JsonlLogEntry[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath);
  const slice = fromOffset > 0 ? raw.subarray(fromOffset) : raw;
  const text = slice.toString("utf8");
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
