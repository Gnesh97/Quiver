import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

export interface StdioToHttpBridgeOptions {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  input?: Readable;
  output?: Writable;
  errOutput?: Writable;
  timeoutMs?: number;
}

function writeLine(output: Writable, message: string): void {
  // Raw newlines in JSON can only be inter-token whitespace, so flattening them is lossless.
  output.write(`${message.replace(/\r?\n/g, " ")}\n`);
}

function extractSseData(body: string): string[] {
  const messages: string[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (data) messages.push(data);
  }
  return messages;
}

export function createStdioToHttpBridge(opts: StdioToHttpBridgeOptions): { close(): void; done: Promise<void> } {
  const fetchFn = opts.fetchImpl ?? fetch;
  const output = opts.output ?? process.stdout;
  const errOutput = opts.errOutput ?? process.stderr;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const rl = readline.createInterface({ input: opts.input ?? process.stdin, crlfDelay: Infinity });
  const pending: Promise<void>[] = [];

  const handleLine = async (rawLine: string): Promise<void> => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      errOutput.write("[acp-mcp-bridge] Invalid JSON line ignored\n");
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      errOutput.write("[acp-mcp-bridge] Invalid JSON-RPC message ignored\n");
      return;
    }
    const { id } = parsed as { id?: string | number | null };
    const fail = (message: string): void => {
      errOutput.write(`[acp-mcp-bridge] request failed: ${message}\n`);
      if (id !== undefined) {
        writeLine(output, JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }));
      }
    };

    try {
      const res = await fetchFn(opts.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: line,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
      });
      const text = await res.text();
      if (!res.ok) {
        fail(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        return;
      }
      if (!text.trim()) return;
      const isSse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
      for (const message of isSse ? extractSseData(text) : [text]) writeLine(output, message);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  };

  const done = new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      pending.push(handleLine(line));
    });
    rl.once("close", () => {
      void Promise.allSettled(pending).then(() => resolve());
    });
  });

  return {
    close() {
      controller.abort();
      rl.close();
    },
    done
  };
}
