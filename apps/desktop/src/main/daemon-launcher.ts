import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { RuntimeInfoSchema, type DaemonConnectionInfo, type RuntimeInfo } from "@acp/shared";

const execFileAsync = promisify(execFile);
const REQUEST_TIMEOUT_MS = 2000;
/** How long the daemon of another app instance may take after ours gave way to it. */
const OTHER_DAEMON_TIMEOUT_MS = 8000;

/** Keeps the connection of the running daemon, including its token, across restarts of the app. */
export interface ConnectionStore {
  load(): DaemonConnectionInfo | null;
  save(info: DaemonConnectionInfo): void;
}

async function checkHealth(info: DaemonConnectionInfo): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: unknown; pid?: unknown };
    return body.ok === true && body.pid === info.pid;
  } catch {
    return false;
  }
}

function readRuntimeInfo(dataDir: string): RuntimeInfo | null {
  const file = path.join(dataDir, "runtime.json");
  if (!fs.existsSync(file)) return null;
  try {
    return RuntimeInfoSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** Whether a daemon answers there that does not accept our token. */
async function isForeignDaemon({ port }: RuntimeInfo): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })).status === 401;
  } catch {
    return false;
  }
}

/** A version manager's shim runs node as a second process, so the PID of our child would not be the daemon's. */
async function resolveNode(nodeBin: string, cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(nodeBin, ["-p", "process.execPath"], { cwd, windowsHide: true, timeout: 10_000 });
    return stdout.trim();
  } catch (err: unknown) {
    throw new Error(`Failed to spawn sidecar daemon with ${nodeBin}: ${(err as Error).message}`);
  }
}

export async function ensureDaemonRunning(
  dataDir: string,
  daemonEntry: string,
  store: ConnectionStore,
  timeoutMs = 30_000
): Promise<DaemonConnectionInfo> {
  // Not runtime.json: a worker can write that file and would be sent the token.
  const existing = store.load();
  if (existing && (await checkHealth(existing))) return existing;

  const token = crypto.randomBytes(32).toString("hex");
  const cwd = path.resolve(dataDir, "..");
  const nodeBin = await resolveNode(process.env.ACP_NODE_BIN ?? "node", cwd);
  const child = spawn(nodeBin, [daemonEntry], {
    cwd,
    env: { ...process.env, ACP_DATA_DIR: dataDir },
    detached: true,
    // The token goes through stdin: the CLIs the daemon starts would inherit it from the environment.
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true
  });
  let spawnErr: Error | null = null;
  child.once("error", (err) => {
    spawnErr = err;
  });
  // A process that exits early closes the pipe; the timeout below reports it.
  child.stdin.on("error", () => {}).end(token);
  child.unref();

  let deadline = Date.now() + timeoutMs;
  child.once("exit", () => { deadline = Math.min(deadline, Date.now() + OTHER_DAEMON_TIMEOUT_MS); });
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(`Failed to spawn sidecar daemon with ${nodeBin}: ${(spawnErr as Error).message}`);
    }
    const info = readRuntimeInfo(dataDir);
    // The file may be stale or written by a worker, and whoever listens on its port would be sent the token.
    const connection = info && info.pid === child.pid ? { ...info, token } : null;
    if (connection && (await checkHealth(connection))) {
      try {
        store.save(connection);
      } catch (err: unknown) {
        child.kill();
        throw new Error(`The daemon was stopped because its access token could not be saved: ${(err as Error).message}`);
      }
      return connection;
    }
    // Another instance of the app may have started the daemon first.
    const other = store.load();
    if (other && (await checkHealth(other))) return other;
    await new Promise((r) => setTimeout(r, 150));
  }
  // Nobody has the token of a daemon that finishes starting after this, and it would lock out the next one.
  if (child.exitCode === null && child.signalCode === null && child.kill()) {
    throw new Error(`Timed out waiting for sidecar daemon to start after ${timeoutMs / 1000}s, so it was stopped. Start the app again.`);
  }
  const running = readRuntimeInfo(dataDir);
  if (running && (await isForeignDaemon(running))) {
    throw new Error(`A daemon is already running (PID ${running.pid}), but this app does not have its access token. ` +
      "End that process, then start the app again. Its running tasks will be interrupted.");
  }
  throw new Error("Timed out waiting for sidecar daemon to start");
}
