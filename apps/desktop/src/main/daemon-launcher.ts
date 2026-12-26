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
const STOP_TIMEOUT_MS = 10_000;
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_REPORTED_CHARS = 1500;

/** Keeps the connection of the running daemon, including its token, across restarts of the app. */
export interface ConnectionStore {
  load(): DaemonConnectionInfo | null;
  save(info: DaemonConnectionInfo): void;
}

/** Null when the daemon does not answer. */
async function checkHealth(info: DaemonConnectionInfo, requestTimeoutMs = REQUEST_TIMEOUT_MS): Promise<{ version?: unknown } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: unknown; pid?: unknown; version?: unknown };
    return body.ok === true && body.pid === info.pid ? body : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface StopResult {
  stopped: boolean;
  /** The HTTP status of a refusal, 409 while tasks are active. Null when the daemon runs on without having answered. */
  status: number | null;
}

export interface StopDaemonOptions {
  requestTimeoutMs?: number;
  stopTimeoutMs?: number;
}

/** Resolves once the daemon has exited or is known to keep running. */
export async function stopDaemon(connection: DaemonConnectionInfo, opts: StopDaemonOptions = {}): Promise<StopResult> {
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const stopTimeoutMs = opts.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  const { port, pid, token } = connection;
  let isRefused = false;
  try {
    const { status } = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    // 503: another instance of the app asked first.
    if (status !== 200 && status !== 503) return { stopped: false, status };
  } catch (err: unknown) {
    isRefused = ((err as Error).cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED";
    if (!isRefused && (await checkHealth(connection, requestTimeoutMs))) return { stopped: false, status: null };
  }
  // The next daemon is locked out for as long as this process exists. It exits right after it stops listening, so a
  // process that is there long after a refused connection only has the same PID.
  const deadline = Date.now() + (isRefused ? requestTimeoutMs : stopTimeoutMs);
  while (isAlive(pid)) {
    if (Date.now() > deadline) {
      if (isRefused) break;
      throw new Error(`The daemon (PID ${pid}) does not stop. End that process, then start the app again.`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { stopped: true, status: null };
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
async function isForeignDaemon({ port }: RuntimeInfo, requestTimeoutMs = REQUEST_TIMEOUT_MS): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(requestTimeoutMs) })).status === 401;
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

/** What the daemon wrote since `offset`, without stack traces. */
function readLogTail(logFile: string, offset: number): string {
  try {
    const lines = fs.readFileSync(logFile).subarray(offset).toString("utf8").split(/\r?\n/);
    return lines.filter((line) => !/^\s+at /.test(line)).join("\n").trim().slice(-MAX_REPORTED_CHARS);
  } catch {
    return "";
  }
}

export interface EnsureDaemonOptions {
  requestTimeoutMs?: number;
  otherDaemonTimeoutMs?: number;
  pollIntervalMs?: number;
}

export async function ensureDaemonRunning(
  dataDir: string,
  daemonEntry: string,
  store: ConnectionStore,
  timeoutMs = 30_000,
  expectedVersion?: string,
  resolveLoginPath?: () => Promise<string | null>,
  opts: EnsureDaemonOptions = {}
): Promise<DaemonConnectionInfo> {
  const requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const otherDaemonTimeoutMs = opts.otherDaemonTimeoutMs ?? OTHER_DAEMON_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? 150;
  // Not runtime.json: a worker can write that file and would be sent the token.
  const existing = store.load();
  const health = existing && (await checkHealth(existing, requestTimeoutMs));
  if (existing && health) {
    if (expectedVersion === undefined || health.version === expectedVersion) return existing;
    if (!(await stopDaemon(existing, { requestTimeoutMs })).stopped) return { ...existing, outdated: true };
  }

  const token = crypto.randomBytes(32).toString("hex");
  const cwd = path.resolve(dataDir, "..");
  const nodeBin = await resolveNode(process.env.ACP_NODE_BIN ?? "node", cwd);
  const env: NodeJS.ProcessEnv = { ...process.env, ACP_DATA_DIR: dataDir };
  // The daemon finds the CLIs on this PATH.
  const loginPath = await resolveLoginPath?.();
  // Windows calls it "Path", and a second spelling would leave it open which one wins.
  if (loginPath) env[Object.keys(env).find((k) => process.platform === "win32" && k.toUpperCase() === "PATH") ?? "PATH"] = loginPath;
  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(dataDir, "daemon.log");
  // shortcut: the size is only limited here, at the start of a daemon; rotate in the daemon if it ever logs a lot.
  if ((fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) fs.truncateSync(logFile);
  const log = fs.openSync(logFile, "a", 0o600);
  const logStart = fs.fstatSync(log).size;
  const child = spawn(nodeBin, [daemonEntry], {
    cwd,
    env,
    detached: true,
    // The token goes through stdin: the CLIs the daemon starts would inherit it from the environment.
    stdio: ["pipe", "ignore", log],
    windowsHide: true
  });
  fs.closeSync(log);
  let spawnErr: Error | null = null;
  child.once("error", (err) => {
    spawnErr = err;
  });
  // A process that exits early closes the pipe; the timeout below reports it.
  child.stdin!.on("error", () => {}).end(token);
  child.unref();

  let deadline = Date.now() + timeoutMs;
  child.once("exit", () => { deadline = Math.min(deadline, Date.now() + otherDaemonTimeoutMs); });
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(`Failed to spawn sidecar daemon with ${nodeBin}: ${(spawnErr as Error).message}`);
    }
    const info = readRuntimeInfo(dataDir);
    // The file may be stale or written by a worker, and whoever listens on its port would be sent the token.
    const connection = info && info.pid === child.pid ? { ...info, token, outdated: false } : null;
    if (connection && (await checkHealth(connection, requestTimeoutMs))) {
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
    if (other && (await checkHealth(other, requestTimeoutMs))) return other;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  // Nobody has the token of a daemon that finishes starting after this, and it would lock out the next one.
  if (child.exitCode === null && child.signalCode === null && child.kill()) {
    throw new Error(`Timed out waiting for sidecar daemon to start after ${timeoutMs / 1000}s, so it was stopped. Start the app again.\n\nLog file: ${logFile}`);
  }
  const running = readRuntimeInfo(dataDir);
  if (running && (await isForeignDaemon(running, requestTimeoutMs))) {
    throw new Error(`A daemon is already running (PID ${running.pid}), but this app does not have its access token. ` +
      "End that process, then start the app again. Its running tasks will be interrupted.");
  }
  throw new Error(`The daemon stopped while it was starting (${child.signalCode ?? `exit code ${child.exitCode}`}).\n\n` +
    `${readLogTail(logFile, logStart)}\n\nLog file: ${logFile}`);
}
