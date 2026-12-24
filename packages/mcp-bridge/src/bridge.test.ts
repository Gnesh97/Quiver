import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createStdioToHttpBridge } from "./bridge.js";

async function run(lines: string[], fetchImpl: typeof fetch) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errOutput = new PassThrough();
  let out = "";
  let err = "";
  output.on("data", (chunk) => { out += String(chunk); });
  errOutput.on("data", (chunk) => { err += String(chunk); });
  const bridge = createStdioToHttpBridge({
    url: "http://127.0.0.1:43123/mcp/worker?workspaceId=ws_1",
    token: "secret-token",
    fetchImpl,
    input,
    output,
    errOutput
  });
  input.end(lines.map((l) => `${l}\n`).join(""));
  await bridge.done;
  return { messages: out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown), out, err };
}

const request = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" });
const reply = (id: number) => ({ jsonrpc: "2.0", id, result: { tools: [] } });

describe("createStdioToHttpBridge", () => {
  it("forwards lines with Bearer auth and writes a JSON response as one line", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      new Response(JSON.stringify(reply(1), null, 2), { headers: { "content-type": "application/json" } }));
    const { messages, out } = await run([request(1)], fetchImpl as typeof fetch);

    expect(messages).toEqual([reply(1)]);
    expect(out.trim()).not.toContain("\n");
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: request(1),
      headers: {
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      }
    });
  });

  it("extracts SSE data payloads", async () => {
    const fetchImpl = vi.fn(async () => new Response(
      `event: message\r\ndata: ${JSON.stringify(reply(2))}\r\n\r\n`,
      { headers: { "content-type": "text/event-stream" } }
    ));
    const { messages } = await run([request(2)], fetchImpl);
    expect(messages).toEqual([reply(2)]);
  });

  it.each([401, 500])("maps HTTP %i to a JSON-RPC error", async (status) => {
    const { messages, out } = await run([request(3)], vi.fn(async () => new Response("nope", { status })));
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 3, error: { code: -32000, message: `HTTP ${status}: nope` } }]);
    expect(out).not.toContain("secret-token");
  });

  it("maps a network failure to a JSON-RPC error", async () => {
    const { messages, err } = await run([request(4)], vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    expect(messages).toEqual([{ jsonrpc: "2.0", id: 4, error: { code: -32000, message: "ECONNREFUSED" } }]);
    expect(err).toContain("ECONNREFUSED");
  });

  it("stays silent on stdout when a notification fails or is accepted", async () => {
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const failed = await run([note], vi.fn(async () => new Response("boom", { status: 500 })));
    expect(failed.out).toBe("");
    expect(failed.err).toContain("HTTP 500");
    const accepted = await run([note], vi.fn(async () => new Response(null, { status: 202 })));
    expect(accepted.out).toBe("");
  });

  it("reports malformed input to stderr without corrupting stdout", async () => {
    const fetchImpl = vi.fn();
    const { out, err } = await run(["not-json", "null"], fetchImpl as unknown as typeof fetch);
    expect(out).toBe("");
    expect(err).toContain("Invalid JSON");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
