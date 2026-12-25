// Installs, upgrades and uninstalls the packaged app, with and without its daemon running: `pnpm test:installer <setup.exe>`.
// It works on the real per-user install and user data, so it runs on a throwaway CI machine only.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.platform !== "win32" || !process.env.CI) {
  console.error("Refusing to run: this installs and uninstalls the app for the current user. It runs only on Windows with CI set.");
  process.exit(1);
}
assert.ok(process.argv[2], "usage: node scripts/installer-lifecycle.mjs <setup.exe>");
const setup = path.resolve(process.argv[2]);
assert.ok(fs.existsSync(setup), `no installer at ${setup}`);

// .native expands the 8.3 names of TEMP; the installer compares process paths with the install directory as text.
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acp installer ")));
const installDir = path.join(temp, "app");
const sidecar = path.join(installDir, "resources", "sidecar");
const node = path.join(sidecar, "node.exe");
const uninstaller = path.join(installDir, "Uninstall Quiver.exe");
// Where the packaged app keeps them (apps/desktop/src/main/index.ts), so that the uninstaller is tested against them.
const userData = path.join(process.env.APPDATA, "gnsh-orchestrator");
const dataDir = path.join(userData, "data");
const repoDir = path.join(temp, "repo");

async function until(what, check, timeoutMs = 60_000) {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(200)) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
  }
}

/**
 * Runs an installer or uninstaller and returns its exit code. Arguments go unquoted, as NSIS wants for /D= and _?=,
 * which must be last. A dialog nobody can answer ends in the timeout.
 */
async function run(what, exe, args, timeoutMs = 5 * 60_000) {
  console.log(`${what}: ${path.basename(exe)} ${args.join(" ")}`);
  const child = spawn(exe, args, { argv0: `"${exe}"`, windowsVerbatimArguments: true, stdio: "inherit" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "inherit" });
    } catch {
      child.kill();
    }
  }, timeoutMs);
  const [code] = await once(child, "exit").finally(() => clearTimeout(timer));
  assert.ok(!timedOut, `${what} did not finish within ${timeoutMs / 1000}s; it is probably showing a dialog`);
  return code;
}

/** Run from a copy, as the installer does on an upgrade: in place, its running-app check would end the uninstaller itself. */
function uninstall(what, extra = []) {
  const copy = path.join(temp, "uninstaller", "uninstall.exe");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(uninstaller, copy);
  // _?= makes NSIS stay in this process, so that there is something to wait for.
  return run(what, copy, ["/S", "/currentuser", ...extra, `_?=${installDir}`]);
}

/** Every installed file with its size and time of change. */
function snapshot() {
  return fs.readdirSync(installDir, { recursive: true }).sort().map((name) => {
    const stat = fs.statSync(path.join(installDir, name));
    return stat.isDirectory() ? name : `${name} ${stat.size} ${stat.mtimeMs}`;
  });
}

let daemon;
/** Started as the app starts it: from the install directory, with the token on stdin. */
async function startDaemon() {
  const token = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(dataDir, { recursive: true });
  daemon = spawn(node, [path.join(sidecar, "daemon", "dist", "index.js")], {
    cwd: userData,
    env: { ...process.env, ACP_DATA_DIR: dataDir, ACP_CONFIG_DIR: path.join(userData, "config"), ACP_DEFAULTS_DIR: path.join(sidecar, "config") },
    stdio: ["pipe", "inherit", "inherit"]
  });
  daemon.stdin.end(token);
  const { port } = await until("daemon start", () => {
    assert.equal(daemon.exitCode, null, "the daemon exited");
    const file = path.join(dataDir, "runtime.json");
    if (!fs.existsSync(file)) return false;
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    return info.pid === daemon.pid && info;
  });
  return async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000)
    });
    return { status: res.status, body: await res.json() };
  };
}

async function stopDaemon(request) {
  const exited = once(daemon, "exit", { signal: AbortSignal.timeout(60_000) });
  assert.equal((await request("/api/shutdown", {})).status, 200);
  assert.equal((await exited)[0], 0);
  // Windows lets go of the program of an ended process a little later.
  await until("node.exe to be released", () => {
    try {
      fs.closeSync(fs.openSync(node, "r+"));
      return true;
    } catch {
      return false;
    }
  });
}

try {
  assert.equal(await run("install", setup, ["/S", `/D=${installDir}`]), 0);
  assert.ok(fs.existsSync(node), "resources\\sidecar\\node.exe is missing");
  assert.ok(fs.existsSync(uninstaller), "the uninstaller is missing");
  const { version } = JSON.parse(fs.readFileSync(path.join(sidecar, "daemon", "package.json"), "utf8"));

  let request = await startDaemon();
  const health = await request("/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.version, version);

  fs.mkdirSync(repoDir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=smoke", "-c", "user.email=smoke@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repoDir });
  git("init", "-b", "main");
  git("commit", "--allow-empty", "-m", "init");
  const workspace = await request("/api/workspaces", { name: "installer", rootPath: repoDir });
  assert.equal(workspace.status, 201, JSON.stringify(workspace.body));
  const memoryUrl = `/api/workspaces/${workspace.body.id}/memory`;
  const added = await request(memoryUrl, { kind: "note", title: "Installer", content: "Survives the zanzibar upgrade", tags: [] });
  assert.equal(added.status, 201, JSON.stringify(added.body));

  // An upgrade or uninstall that goes through removes this, so it shows which of the two happened.
  const marker = path.join(installDir, "resources", "installed-before.txt");
  fs.writeFileSync(marker, "first install");
  const before = snapshot();
  const assertUntouched = async (what) => {
    assert.deepEqual(snapshot(), before, `${what} changed the installed files`);
    assert.equal(daemon.exitCode, null, `${what} ended the daemon`);
    assert.equal((await request("/health")).status, 200);
  };

  // Without /D=, so that the installer finds the installation in the registry, as it does for a user.
  assert.equal(await run("upgrade while the daemon runs", setup, ["/S"]), 2);
  await assertUntouched("the refused upgrade");
  assert.equal(await uninstall("uninstall while the daemon runs"), 2);
  await assertUntouched("the refused uninstall");

  await stopDaemon(request);
  assert.equal(await run("upgrade", setup, ["/S"]), 0);
  assert.ok(!fs.existsSync(marker), "the upgrade did not replace the installation");
  assert.ok(fs.existsSync(node), "the upgrade did not install to the same directory");
  assert.equal(JSON.parse(fs.readFileSync(path.join(sidecar, "daemon", "package.json"), "utf8")).version, version);

  request = await startDaemon();
  const found = await request(`${memoryUrl}?q=zanzibar`);
  assert.deepEqual(found.body.items?.map((item) => item.id), [added.body.item.id], JSON.stringify(found.body));
  await stopDaemon(request);

  assert.equal(await uninstall("uninstall"), 0);
  const left = fs.existsSync(installDir) ? fs.readdirSync(installDir) : [];
  assert.deepEqual(left, [], "files are left in the install directory");
  assert.ok(fs.existsSync(path.join(dataDir, "acp.sqlite")), "the user's data is gone");

  // Asked for, the data goes too, although its folder is not named after the product.
  assert.equal(await run("install again", setup, ["/S", `/D=${installDir}`]), 0);
  // Task folders link to directories of the user's repository. Removing the data must not reach through such a link.
  const linked = path.join(temp, "linked");
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked, "keep.txt"), "keep");
  fs.symlinkSync(linked, path.join(dataDir, "linked"), "junction");
  assert.equal(await uninstall("uninstall with the data", ["--delete-app-data"]), 0);
  assert.ok(fs.existsSync(path.join(linked, "keep.txt")), "removing the data deleted files outside it");
  assert.ok(!fs.existsSync(userData), "the user's data is still there");
  console.log("installer lifecycle: ok");
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null && daemon.kill()) await once(daemon, "exit");
  try {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    // The failure that got here matters more than a leftover on a throwaway machine.
    console.warn(`Could not remove ${temp}: ${err.message}`);
  }
}
