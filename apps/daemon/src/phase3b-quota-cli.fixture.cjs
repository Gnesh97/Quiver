const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const [controlDir, scenario, adapter, ...argv] = process.argv.slice(2);
const args = argv.slice(0, argv.indexOf("--"));
const prompt = argv.at(-1);
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const claude = adapter === "claude-code";
const modelFlag = claude ? "--model" : "-m";
const model = flag(modelFlag);
const modelArgs = args.flatMap((arg, index) => {
  const isEffort = claude ? arg === "--effort" : arg === "-c" && args[index + 1]?.startsWith("model_reasoning_effort=");
  return arg === modelFlag || isEffort ? args.slice(index, index + 2) : [];
});
const emit = (data) => console.log(JSON.stringify(data));

async function dispatch() {
  const url = new URL(process.env.ACP_MCP_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/mcp/lead");
  assert.ok(url.searchParams.get("runId"));
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.ACP_MCP_TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "acp_dispatch_task", arguments: { prompt: "Add a greeting.", skipVerification: true } }
    }),
    signal: AbortSignal.timeout(30_000)
  });
  const rpc = await response.json();
  assert.equal(response.status, 200);
  assert.equal(rpc.result?.isError, undefined, JSON.stringify(rpc));
  const { taskId } = JSON.parse(rpc.result.content[0].text);
  assert.ok(taskId);
  emit({ type: "item.completed", item: { type: "agent_message", text: `Dispatched ${taskId}` } });
}

async function waitForRelease(stage) {
  const deadline = Date.now() + 45_000;
  while (!fs.existsSync(path.join(controlDir, `release-${stage}`))) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting to release ${stage}`);
    await delay(20);
  }
}

async function main() {
  if (prompt.startsWith("Review this worktree diff")) {
    emit({ summary: "clean", findings: [] });
    return;
  }
  const lead = flag("--sandbox") === "read-only";
  const stage = lead ? "lead"
    : !claude ? "backup"
    : scenario === "pinned" && model === "claude-opus-5-6" ? "resume" : "primary";
  const file = path.join(controlDir, `launch-${process.pid}-${crypto.randomUUID()}.json`);
  const resumedSession = args.includes("resume") || args.includes("--resume");
  const codexHome = !claude ? path.basename(process.env.CODEX_HOME) : null;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ stage, pid: process.pid, modelArgs, resumedSession, codexHome }));
  fs.renameSync(`${file}.tmp`, file);

  if (lead) return dispatch();
  const greeting = "greeting.txt";
  if (stage === "primary") {
    fs.writeFileSync(greeting, "hello from primary\n");
    emit({ type: "rate_limit_event", session_id: "primary-thread", rate_limit_info: {
      status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.3, resetsAt: 2208996000
    } });
  } else {
    assert.equal(fs.readFileSync(greeting, "utf8"), "hello from primary\n");
    if (stage === "backup") emit({ type: "thread.started", thread_id: "backup-thread" });
  }
  await waitForRelease(stage);
  if (stage === "primary" || (stage === "backup" && scenario === "pinned")) {
    process.exitCode = 1;
    console.error("rate limit reached");
  } else {
    fs.appendFileSync(greeting, `hello from ${stage}\n`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
