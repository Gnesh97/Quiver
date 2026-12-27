// Installs the packaged app and lets it update itself to a newer build from a local feed:
// `pnpm test:update <setup.exe> <directory of the newer build>`.
// It works on the real per-user install and user data, so it runs on a throwaway CI machine only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

if (process.platform !== "win32" || !process.env.CI) {
  console.error("Refusing to run: this installs the app for the current user. It runs only on Windows with CI set.");
  process.exit(1);
}
assert.ok(process.argv[3], "usage: node scripts/update-lifecycle.mjs <setup.exe> <newer release directory>");
const setup = path.resolve(process.argv[2]);
const feed = path.resolve(process.argv[3]);
const next = /^version: (\S+)/m.exec(fs.readFileSync(path.join(feed, "latest.yml"), "utf8"))[1];

const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp update ")));
const installDir = path.join(temp, "app");
const exe = path.join(installDir, "Quiver.exe");
const node = path.join(installDir, "resources", "sidecar", "node.exe");
const userData = path.join(process.env.APPDATA, "gnsh-orchestrator");
const runtimeFile = path.join(userData, "data", "runtime.json");
const repoDir = path.join(temp, "repo");
const logFile = path.join(temp, "app.log");
const CDP = "http://127.0.0.1:9333";

async function until(what, check, timeoutMs = 120_000) {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(500)) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
  }
}

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const servicePid = () => {
  try {
    return JSON.parse(fs.readFileSync(runtimeFile, "utf8")).pid;
  } catch {
    return null;
  }
};
const installedVersion = () => {
  try {
    return execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`]).toString().trim();
  } catch {
    // The installer is replacing the file.
    return "";
  }
};
const endApp = () => {
  try {
    execFileSync("taskkill", ["/F", "/T", "/IM", "Quiver.exe"], { stdio: "ignore" });
  } catch {
    // It is not running.
  }
};

const asked = [];
const server = http.createServer((req, res) => {
  const file = path.join(feed, path.basename(decodeURIComponent(req.url.split("?")[0])));
  asked.push(req.url);
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-length": fs.statSync(file).size });
  fs.createReadStream(file).pipe(res);
});

async function launch() {
  const log = fs.openSync(logFile, "a");
  spawn(exe, ["--remote-debugging-port=9333"], {
    env: { ...process.env, ACP_UPDATE_FEED_URL: `http://127.0.0.1:${server.address().port}` },
    stdio: ["ignore", log, log],
    detached: true
  }).unref();
  fs.closeSync(log);
  const browser = await until("the app window", () => chromium.connectOverCDP(CDP).catch(() => null));
  const page = await until("the app page", () => browser.contexts()[0]?.pages()[0]);
  const connection = await until("the service connection", () => page.evaluate(() => window.acpBridge.getDaemonConnection()).catch(() => null));
  const request = async (url, body) => {
    const res = await fetch(`${connection.baseUrl}${url}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000)
    });
    return { status: res.status, body: await res.json() };
  };
  return { browser, page, connection, request };
}

let terminal;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fs.rmSync(userData, { recursive: true, force: true });

  const installer = spawn(setup, ["/S", `/D=${installDir}`], { argv0: `"${setup}"`, windowsVerbatimArguments: true, stdio: "inherit" });
  assert.equal((await once(installer, "exit", { signal: AbortSignal.timeout(300_000) }))[0], 0, "the install failed");
  const current = installedVersion();
  console.log(`installed ${current}, the feed offers ${next}`);

  // Stands in for a CLI, so that there is a task with a worktree to open a terminal in.
  fs.mkdirSync(path.join(userData, "config"), { recursive: true });
  fs.writeFileSync(path.join(userData, "config", "providers.yaml"),
    `version: 1\nmemberships:\n  - { id: smoke, adapter: codex-cli, label: Smoke, binary: ${JSON.stringify(node)}, priority: 1 }\nerrorRules: {}\n`);
  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "init");

  const { browser, page, connection, request } = await launch();
  const banner = (text) => page.locator("div[role=status]").filter({ hasText: text });
  await banner(`Version ${next} is ready.`).waitFor({ timeout: 300_000 });
  console.log("downloaded by itself after the start");

  const workspace = await request("/api/workspaces", { name: "update", rootPath: repoDir });
  assert.equal(workspace.status, 201, JSON.stringify(workspace.body));
  const task = await request("/api/tasks", { workspaceId: workspace.body.id, prompt: "update" });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  terminal = new WebSocket(`${connection.wsUrl.replace("/ws?", "/ws/terminal?")}&taskId=${task.body.task.id}`);
  await once(terminal, "message", { signal: AbortSignal.timeout(60_000) });
  // The setup dialog of a first start covers the banner.
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "detached" });

  const oldService = servicePid();
  await page.getByRole("button", { name: "Restart to update", exact: true }).click();
  await banner("Finish active work before restarting to update.").waitFor({ timeout: 60_000 });
  assert.ok(isAlive(oldService), "the service was ended although a terminal was open");
  assert.equal(installedVersion(), current, "installed although a terminal was open");
  console.log("refused while a terminal is open");

  terminal.close();
  let isClosed = false;
  browser.on("disconnected", () => { isClosed = true; });
  await until("the app to close for the update", async () => {
    await page.getByRole("button", { name: "Restart to update", exact: true }).click({ timeout: 2_000 }).catch(() => {});
    await sleep(3_000);
    return isClosed;
  });

  await until(`version ${next} to be installed`, () => installedVersion().startsWith(next), 300_000);
  console.log(`installed ${installedVersion()}`);
  assert.ok(!isAlive(oldService), "the old service is still running");
  const newService = await until("the app to start again by itself", () => {
    const pid = servicePid();
    return pid && pid !== oldService && isAlive(pid) && pid;
  });
  console.log(`started again, service ${newService}`);

  // The restarted app has no debugging port, so it is opened once more to look at its data.
  endApp();
  await sleep(3_000);
  const again = await launch();
  const found = await again.request("/api/workspaces");
  assert.deepEqual(found.body.workspaces.map((item) => item.id), [workspace.body.id], JSON.stringify(found.body));
  console.log("the project is still there");
  console.log("update lifecycle: ok");
} catch (err) {
  console.log(`feed requests: ${asked.join(" ")}`);
  if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, "utf8").slice(-6000));
  console.log(execFileSync("tasklist").toString().split("\n").filter((line) => /Quiver|node|Setup|Un_/i.test(line)).join("\n"));
  throw err;
} finally {
  terminal?.close();
  endApp();
  const pid = servicePid();
  if (pid && isAlive(pid)) process.kill(pid);
  server.close();
  server.closeAllConnections();
  // The machine is thrown away; a leftover does not matter.
  await sleep(3_000);
  try {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    console.warn(`Could not remove ${temp}: ${err.message}`);
  }
}
process.exit(0);
