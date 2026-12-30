import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readAgyMcpServerNames, writeAgyMcpConfig } from "./run-orchestrator.js";

const bridge = { serverName: "acp", command: "node", args: ["bridge.js"], env: { ACP_MCP_TOKEN: "secret" } };

it("adds the server without secrets and restores the directory", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-agy-"));
  const file = path.join(cwd, ".agents", "mcp_config.json");
  const restore = writeAgyMcpConfig(cwd, bridge);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ mcpServers: { acp: { command: "node", args: ["bridge.js"] } } });
  restore();
  expect(fs.existsSync(path.join(cwd, ".agents"))).toBe(false);

  const original = '{"mcpServers":{"mine":{"command":"x"}}}';
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, original);
  const restoreExisting = writeAgyMcpConfig(cwd, bridge);
  expect(Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers)).toEqual(["mine", "acp"]);
  restoreExisting();
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  fs.rmSync(cwd, { recursive: true, force: true });
});

it("reads global, plugin, and workspace agy MCP server names while ignoring malformed files", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-agy-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-agy-cwd-"));
  try {
    const globalFile = path.join(homeDir, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(globalFile), { recursive: true });
    fs.writeFileSync(globalFile, JSON.stringify({ mcpServers: { "codebase-memory-mcp": {}, acp: {} } }));

    const pluginFile = path.join(homeDir, ".gemini", "config", "plugins", "my-plugin", "mcp_config.json");
    fs.mkdirSync(path.dirname(pluginFile), { recursive: true });
    fs.writeFileSync(pluginFile, JSON.stringify({ mcpServers: { docs: {}, "codebase-memory-mcp": {} } }));

    const badPlugin = path.join(homeDir, ".gemini", "config", "plugins", "broken", "mcp_config.json");
    fs.mkdirSync(path.dirname(badPlugin), { recursive: true });
    fs.writeFileSync(badPlugin, "{not-json");

    const cwdFile = path.join(cwd, ".agents", "mcp_config.json");
    fs.mkdirSync(path.dirname(cwdFile), { recursive: true });
    fs.writeFileSync(cwdFile, JSON.stringify({ mcpServers: { local: {}, acp: {} } }));

    const names = readAgyMcpServerNames({ homeDir, cwd, exclude: "acp" });
    expect(names.sort()).toEqual([
      "codebase-memory-mcp",
      "docs",
      "local",
      "my-plugin_codebase-memory-mcp",
      "my-plugin_docs"
    ]);
    expect(readAgyMcpServerNames({ homeDir: path.join(homeDir, "missing"), exclude: "acp" })).toEqual([]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
