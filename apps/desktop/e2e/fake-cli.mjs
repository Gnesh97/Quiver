#!/usr/bin/env node
// Stands in for the Codex CLI: same output shapes, no model and no network.
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--version")) {
  console.log("codex 1.0.0");
  process.exit(0);
}

if (process.argv[2] === "login") {
  if (process.argv[3] === "status") {
    if (process.env.CODEX_HOME && fs.existsSync(path.join(process.env.CODEX_HOME, "auth.json"))) {
      console.log("Logged in using ChatGPT");
      process.exit(0);
    }
    console.log("Not logged in");
    process.exit(1);
  }

  console.log("Opening browser for sign-in...");
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const profile = path.basename(process.env.CODEX_HOME ?? "default");
  const payload = {
    sub: "sub-" + profile,
    "https://api.openai.com/auth": { chatgpt_account_id: "acct-" + profile }
  };
  const idToken = `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.sig`;
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), JSON.stringify({ tokens: { id_token: idToken } }));
  console.log("Signed in.");
  process.exit(0);
}

const out = (value) => console.log(JSON.stringify(value));
const item = (value) => out({ type: "item.completed", item: value });
const say = (text) => item({ type: "agent_message", text });
const thread = "00000000-0000-4000-8000-0000000000e2";
out({ type: "thread.started", thread_id: thread });

// Like Codex, it writes its account limits to a session file only.
if (process.env.CODEX_HOME) {
  const now = new Date();
  const two = (value) => String(value).padStart(2, "0");
  const day = path.join(process.env.CODEX_HOME, "sessions", String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()));
  fs.mkdirSync(day, { recursive: true });
  const rate_limits = { primary: { used_percent: 90, window_minutes: 300, resets_in_seconds: 2400 } };
  // What it was asked, for a test to look at.
  fs.appendFileSync(path.join(process.env.CODEX_HOME, "asked.jsonl"), `${JSON.stringify(process.argv.slice(2))}\n`);
  fs.writeFileSync(path.join(day, `rollout-e2e-${thread}.jsonl`),
    `${JSON.stringify({ timestamp: now.toISOString(), type: "event_msg", payload: { type: "token_count", rate_limits } })}\n`);
}

const lead = process.env.ACP_MCP_URL?.includes("/mcp/lead");
/** Calls a tool of the Quiver MCP server this run was given. */
async function callTool(name, args) {
  const response = await fetch(process.env.ACP_MCP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.ACP_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  const body = await response.text();
  if (!response.ok || body.includes('"isError":true') || body.includes('"error":')) throw new Error(`${name} failed: ${response.status} ${body}`);
}

if (lead && process.argv.some((arg) => arg.includes("HOLD_REPLY"))) {
  // Replies slowly, until a test lets it finish.
  say("Thinking about it.");
  const release = path.join(process.env.CODEX_HOME, "release");
  while (!fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 50));
  say("Held answer.");
} else if (lead && process.argv.some((arg) => arg.includes("NO_TASK"))) {
  say("Noted.");
} else if (lead) {
  await callTool("acp_dispatch_task", { prompt: "Add a license note to the README" });
  say("I started a task for that.\n\n- It adds one line to `README.md`\n- You review it before it is merged\n\n```bash\ngit log --oneline\n```");
} else if (process.argv.some((arg) => arg.includes("Propose Markdown notes for "))) {
  say(JSON.stringify({
    summary: "Added project summary note.",
    edits: [{ relPath: "Summary.md", action: "create", summary: "Create summary", content: "# Summary\n\nUpdated from task.\n" }]
  }));
} else if (process.argv.some((arg) => arg.includes("read-only"))) {
  // A review turn may only read, and this stand-in has no opinion.
  say("I could not review this.");
} else {
  // As a real CLI does with a skill that fits the work.
  if (process.argv.some((arg) => arg.includes("# Available skills"))) await callTool("get_skill", { name: "bug-fix" });
  say("I'll read the README, add the note and check the result.");
  item({ type: "command_execution", command: "cat README.md", exit_code: 0, aggregated_output: fs.readFileSync("README.md", "utf8") });
  fs.appendFileSync("README.md", "\nPhase note.\n");
  item({ type: "file_change", changes: [{ path: "README.md", kind: "update" }] });
  item({ type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "Missing script: test" });
  say("Added a short note to **README.md**. There is no test script, so nothing else was checked.");
}
out({ type: "turn.completed" });
