// Proves that the staged daemon works on its bundled Node, away from this repository: `pnpm smoke:packaged [sidecar directory]`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.resolve(process.argv[2] ?? path.join(root, "build/sidecar"));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "acp smoke "));
const sidecar = path.join(temp, "sidecar");
const dataDir = path.join(temp, "data");
const configDir = path.join(temp, "config");
const repoDir = path.join(temp, "repo");
const node = path.join(sidecar, process.platform === "win32" ? "node.exe" : "node");
const daemonDir = path.join(sidecar, "daemon");

async function until(what, check, timeoutMs = 60_000) {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(200)) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
  }
}

/** Resolves with the output once it contains `expected`, which must not be part of `input` itself. */
function runInTerminal(url, input, expected) {
  const socket = new WebSocket(url);
  let output = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No "${expected}" in the terminal output:\n${output}`)), 60_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "input", data: input }));
    socket.onmessage = ({ data }) => {
      output += data;
      if (output.includes(expected)) {
        clearTimeout(timer);
        resolve(output);
      }
    };
    socket.onclose = ({ reason }) => reject(new Error(`Terminal closed: ${reason}\n${output}`));
  }).finally(() => socket.close());
}

let daemon;
try {
  fs.cpSync(source, sidecar, { recursive: true, verbatimSymlinks: true });
  if (!fs.existsSync(path.join(sidecar, "config"))) fs.cpSync(path.join(root, "config"), path.join(sidecar, "config"), { recursive: true });
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "init");
  // Stands in for a CLI: Node rejects the arguments and exits, which leaves a task with a worktree for the terminal.
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(configDir, "providers.yaml"),
    `version: 1\nmemberships:\n  - { id: smoke, adapter: codex-cli, label: Smoke, binary: ${JSON.stringify(node)}, priority: 1 }\nerrorRules: {}\n`);

  const token = crypto.randomBytes(32).toString("hex");
  daemon = spawn(node, [path.join(daemonDir, "dist/index.js")], {
    cwd: temp,
    env: { ...process.env, ACP_DATA_DIR: dataDir, ACP_CONFIG_DIR: configDir, ACP_DEFAULTS_DIR: path.join(sidecar, "config") },
    stdio: ["pipe", "inherit", "inherit"]
  });
  daemon.stdin.end(token);
  const { port } = await until("daemon start", () => {
    assert.equal(daemon.exitCode, null, "the daemon exited");
    const file = path.join(dataDir, "runtime.json");
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8"));
  });
  const request = async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  const health = await request("/health");
  const { version } = JSON.parse(fs.readFileSync(path.join(daemonDir, "package.json"), "utf8"));
  assert.equal(health.status, 200);
  assert.equal(health.body.version, version);
  console.log(`health: version ${version}, ${execFileSync(node, ["--version"]).toString().trim()}`);

  const bridge = execFileSync(node, ["--input-type=module", "-e",
    'console.log((await import("node:url")).fileURLToPath(import.meta.resolve("@acp/mcp-bridge/cli")))'], { cwd: daemonDir }).toString().trim();
  assert.ok(fs.existsSync(bridge), `the MCP bridge is missing: ${bridge}`);
  console.log("mcp bridge: found");

  const workspace = await request("/api/workspaces", { name: "smoke", rootPath: repoDir });
  assert.equal(workspace.status, 201, JSON.stringify(workspace.body));
  const memoryUrl = `/api/workspaces/${workspace.body.id}/memory`;
  const added = await request(memoryUrl, { kind: "note", title: "Smoke", content: "The packaged zanzibar works", tags: [] });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const found = await request(`${memoryUrl}?q=zanzibar`);
  assert.deepEqual(found.body.items.map((item) => item.id), [added.body.item.id]);
  console.log("memory: written and found");

  const started = await request("/api/tasks", { workspaceId: workspace.body.id, prompt: "smoke" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const taskId = started.body.task.id;
  await runInTerminal(`ws://127.0.0.1:${port}/ws/terminal?token=${token}&taskId=${taskId}`,
    process.platform === "win32" ? 'echo "smoke-$(6*7)"\r' : 'echo "smoke-$((6*7))"\r', "smoke-42");
  console.log("terminal: ran a command");

  const exited = once(daemon, "exit");
  // Refused with 409 until the task has settled.
  await until("shutdown", async () => (await request("/api/shutdown", {})).status === 200);
  assert.equal((await exited)[0], 0);
  assert.ok(!fs.existsSync(path.join(dataDir, "daemon.lock")));
  console.log("shutdown: clean");
} finally {
  if (daemon && daemon.exitCode === null && daemon.kill()) await once(daemon, "exit");
  // Windows frees the files of a process that just ended a little later.
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
