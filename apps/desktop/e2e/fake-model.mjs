#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
if (process.argv.includes("--version")) {
  console.log("1.0.0");
  process.exit(0);
}
const dir = path.dirname(fileURLToPath(import.meta.url));
const file = name => path.join(dir, name);
const args = process.argv.slice(2);
const claude = args.includes("stream-json");
const readOnly = args.includes("read-only") || (claude && !args.includes("acceptEdits"));
const steps = fs.existsSync(file("steps.json")) ? JSON.parse(fs.readFileSync(file("steps.json"))) : [];
const step = steps.shift() ?? {};
fs.writeFileSync(file("steps.json"), JSON.stringify(steps));
fs.appendFileSync(file("calls.jsonl"), JSON.stringify(args) + "\n");
const emit = event => console.log(JSON.stringify(event));
const thread = "00000000-0000-4000-8000-0000000000e3";
if (!claude) emit({ type: "thread.started", thread_id: thread });
if (step.used !== undefined && claude) {
  emit({ type: "rate_limit_event", rate_limit_info: {
    status: "allowed_warning", utilization: step.used / 100, rateLimitType: "five_hour", resetsAt: step.reset
  } });
}
if (step.used !== undefined && process.env.CODEX_HOME) {
  const now = new Date();
  const day = path.join(process.env.CODEX_HOME, "sessions", ...now.toISOString().slice(0, 10).split("-"));
  fs.mkdirSync(day, { recursive: true });
  const rate_limits = { primary: { used_percent: step.used, window_minutes: 300, resets_at: step.reset ?? Math.floor(Date.now()/1000)+2400 } };
  fs.writeFileSync(path.join(day, `rollout-e2e-${thread}.jsonl`), JSON.stringify({
    timestamp: now.toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits }
  }) + "\n");
}
if (step.hold) {
  for (let i = 0; i < 600 && !fs.existsSync(file("release")); i++) await new Promise(resolve => setTimeout(resolve, 50));
}
if (step.limit) {
  if (!process.env.ACP_MCP_URL?.includes("/mcp/lead")) fs.writeFileSync("partial.txt", "Saved before the limit.\n");
  console.error("rate limit exceeded");
  process.exit(1);
}
const prompt = args.at(-1);
let text = "Finished model check.";
if (prompt.includes("finalSpec")) {
  text = JSON.stringify({ edgeCases: [], costRisks: [], finalSpec: "Reviewed plan", assumptions: [],
    tasks: [{ key: "one", title: "Build note", prompt: "Build note", files: ["README.md"], dependsOn: [] }] });
} else if (prompt.includes("acceptanceCriteria")) {
  text = JSON.stringify({ summary: "Draft", design: "Add note", acceptanceCriteria: ["Works"], affectedModules: ["README"] });
} else if (!readOnly && !process.env.ACP_MCP_URL?.includes("/mcp/lead") && fs.existsSync("README.md")) {
  fs.appendFileSync("README.md", "\nModel test note.\n");
}
if (claude) emit({ type: "result", subtype: "success", result: text, session_id: thread });
else {
  emit({ type: "item.completed", item: { type: "agent_message", text } });
  emit({ type: "turn.completed" });
}
