import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RuntimeInfoSchema, type DaemonConnectionInfo, type RuntimeInfo } from "@acp/shared";

/** Keeps the connection of the running daemon, including its token, across restarts of the app. */
export interface ConnectionStore {
  load(): DaemonConnectionInfo | null;
  save(info: DaemonConnectionInfo): void;
}

async function checkHealth(info: DaemonConnectionInfo): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` }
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
    return (await fetch(`http://127.0.0.1:${port}/health`)).status === 401;
  } catch {
    return false;
  }
}

export async function ensureDaemonRunning(
  dataDir: string,
  daemonEntry: string,
  store: ConnectionStore,
  timeoutMs = 8000
): Promise<DaemonConnectionInfo> {
  // Not runtime.json: a worker can write that file and would be sent the token.
  const existing = store.load();
  if (existing && (await checkHealth(existing))) return existing;

  const token = crypto.randomBytes(32).toString("hex");
  const nodeBin = process.env.ACP_NODE_BIN ?? "node";
  const child = spawn(nodeBin, [daemonEntry], {
    cwd: path.resolve(dataDir, ".."),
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

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(`Failed to spawn sidecar daemon with ${nodeBin}: ${(spawnErr as Error).message}`);
    }
    const info = readRuntimeInfo(dataDir);
    const connection = info && { ...info, token };
    if (connection && (await checkHealth(connection))) {
      store.save(connection);
      return connection;
    }
    // Another instance of the app may have started the daemon first.
    const other = store.load();
    if (other && (await checkHealth(other))) return other;
    await new Promise((r) => setTimeout(r, 150));
  }
  const running = readRuntimeInfo(dataDir);
  if (running && (await isForeignDaemon(running))) {
    throw new Error(`A daemon is already running (PID ${running.pid}), but this app does not have its access token. ` +
      "End that process, then start the app again. Its running tasks will be interrupted.");
  }
  throw new Error("Timed out waiting for sidecar daemon to start");
}
