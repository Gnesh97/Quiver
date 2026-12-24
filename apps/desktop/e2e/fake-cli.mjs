#!/usr/bin/env node
// Stands in for the Codex CLI: same output shapes, no model and no network.
import fs from "node:fs";

if (process.argv.includes("--version")) {
  console.log("codex 1.0.0");
  process.exit(0);
}

const out = (value) => console.log(JSON.stringify(value));
const item = (value) => out({ type: "item.completed", item: value });
const say = (text) => item({ type: "agent_message", text });
out({ type: "thread.started", thread_id: "e2e" });

const lead = process.env.ACP_MCP_URL?.includes("/mcp/lead");
if (lead) {
  const response = await fetch(process.env.ACP_MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.ACP_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "acp_dispatch_task", arguments: { prompt: "Add a license note to the README" } } })
  });
  if (!response.ok) throw new Error(`dispatch failed: ${response.status}`);
  say("I started a task for that.\n\n- It adds one line to `README.md`\n- You review it before it is merged\n\n```bash\ngit log --oneline\n```");
} else if (process.argv.some((arg) => arg.includes("read-only"))) {
  // A review turn may only read, and this stand-in has no opinion.
  say("I could not review this.");
} else {
  say("I'll read the README, add the note and check the result.");
  item({ type: "command_execution", command: "cat README.md", exit_code: 0, aggregated_output: fs.readFileSync("README.md", "utf8") });
  fs.appendFileSync("README.md", "\nPhase note.\n");
  item({ type: "file_change", changes: [{ path: "README.md", kind: "update" }] });
  item({ type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "Missing script: test" });
  say("Added a short note to **README.md**. There is no test script, so nothing else was checked.");
}
out({ type: "turn.completed" });
