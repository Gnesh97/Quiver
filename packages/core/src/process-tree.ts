import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SHIM_JS_RE = /"(?:%~dp0|%dp0%)[\\/]([^"\r\n]+?\.(?:m|c)?js)"\s+%\*/i;

export interface SpawnOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
}

export interface ResolveExecutableOptions {
  platform?: NodeJS.Platform;
  nodeBin?: string;
  lookupBinary?: (command: string) => string[];
}

function defaultWhereLookup(command: string): string[] {
  try {
    const out = execFileSync("where.exe", [command], { encoding: "utf8", shell: false, windowsHide: true });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function resolveExecutable(
  command: string,
  args: string[],
  opts: ResolveExecutableOptions = {}
): { command: string; args: string[] } {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return { command, args };

  const absolute = path.isAbsolute(command) || path.win32.isAbsolute(command);
  if (absolute && command.toLowerCase().endsWith(".exe")) {
    return { command, args };
  }

  const lookup = opts.lookupBinary ?? defaultWhereLookup;
  const candidates = absolute ? [command] : lookup(command);
  const exe = candidates.find((c) => c.toLowerCase().endsWith(".exe"));
  if (exe) return { command: exe, args };

  const shim = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
  if (shim && fs.existsSync(shim)) {
    const shimText = fs.readFileSync(shim, "utf8");
    const match = SHIM_JS_RE.exec(shimText);
    if (match?.[1]) {
      const targetJs = path.resolve(path.dirname(shim), match[1].replace(/[\\/]/g, path.sep));
      if (fs.existsSync(targetJs)) {
        const nodeBin = opts.nodeBin ?? process.env.ACP_NODE_BIN ?? process.execPath;
        return { command: nodeBin, args: [targetJs, ...args] };
      }
    }
    throw new Error(`Cannot resolve shell-free JS entrypoint from Windows shim: ${shim}`);
  }

  return { command, args };
}

export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const resolved = resolveExecutable(command, args);
  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    shell: false,
    windowsHide: true
  });
  // A process that exits early closes the pipe; its exit code carries the error.
  child.stdin?.on("error", () => {}).end(options.stdin);
  return child;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return canSignal(pid);
}

function canSignal(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!canSignal(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !canSignal(pid);
}

// shortcut: Windows uses taskkill /PID /T /F for <2s tree kill instead of a native Win32 Job Object addon;
// upgrade to JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE if hard-crashed daemons ever leak orphan grandchildren before startup reconciliation.
export async function killProcessTree(pid: number, graceMs = 600): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    if (!isProcessAlive(pid)) return;
    try {
      // Keep the parent alive until taskkill has identified its descendants.
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        shell: false, windowsHide: true, timeout: 1400
      });
    } catch (err) {
      if (isProcessAlive(pid)) throw err;
    }
    if (!(await waitForExit(pid, 400))) throw new Error(`Process ${pid} did not exit after taskkill`);
    return;
  }

  // A detached POSIX group may still contain descendants after its leader exits.
  const target = canSignal(-pid) ? -pid : pid;
  if (!canSignal(target)) return;
  try {
    process.kill(target, "SIGTERM");
  } catch (err) {
    if (canSignal(target)) throw err;
  }
  if (await waitForExit(target, Math.min(Math.max(graceMs, 0), 1000))) return;

  try {
    process.kill(target, "SIGKILL");
  } catch (err) {
    if (canSignal(target)) throw err;
  }
  if (!(await waitForExit(pid, 800))) throw new Error(`Process ${pid} did not exit after SIGKILL`);
}
