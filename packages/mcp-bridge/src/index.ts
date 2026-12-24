#!/usr/bin/env node
import { createStdioToHttpBridge } from "./bridge.js";

const url = process.env.ACP_MCP_URL;
const token = process.env.ACP_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write("[acp-mcp-bridge] ACP_MCP_URL and ACP_MCP_TOKEN are required in environment.\n");
  process.exit(1);
}

const bridge = createStdioToHttpBridge({ url, token });
process.once("SIGTERM", () => bridge.close());
process.once("SIGINT", () => bridge.close());
await bridge.done;
