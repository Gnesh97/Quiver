import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writeAgyMcpConfig } from "./run-orchestrator.js";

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
