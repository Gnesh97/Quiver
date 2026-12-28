import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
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
  /** Where the program is started. A bare name never resolves to a file in there: it may be anybody's repository. */
  cwd?: string;
  nodeBin?: string;
  lookupBinary?: (command: string) => string[];
}

export function windowsSystem32Path(executable: string, env: NodeJS.ProcessEnv = process.env): string {
  const lookup = (name: string) =>
    Object.entries(env).find(([key, value]) => key.toUpperCase() === name && value)?.[1];
  const root = env.SystemRoot || env.SYSTEMROOT || lookup("SYSTEMROOT")
    || env.windir || env.WINDIR || lookup("WINDIR") || "C:\\Windows";
  return path.win32.join(root, "System32", executable);
}

export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return windowsSystem32Path("WindowsPowerShell\\v1.0\\powershell.exe", env);
}

function defaultWhereLookup(command: string): string[] {
  try {
    // where.exe searches its own working directory first, so it gets one that only Windows can write to.
    const where = windowsSystem32Path("where.exe");
    const out = execFileSync(where, [command], {
      cwd: path.win32.dirname(where), encoding: "utf8", shell: false, windowsHide: true
    });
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
  // Windows looks for a bare name in the working directory before PATH.
  const bare = !absolute && !/[\\/]/.test(command);
  const insideCwd = (file: string) => {
    if (opts.cwd === undefined) return false;
    const relative = path.win32.relative(opts.cwd, file);
    return relative !== ".." && !relative.startsWith("..\\") && !path.win32.isAbsolute(relative);
  };
  const candidates = absolute ? [command] : lookup(command)
    .filter((c) => !bare || ((path.isAbsolute(c) || path.win32.isAbsolute(c)) && !insideCwd(c)));
  const exe = candidates.find((c) => /\.(exe|com)$/i.test(c));
  if (exe) return { command: exe, args };

  const shim = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
  if (shim && fs.existsSync(shim)) {
    const nodeBin = opts.nodeBin ?? process.env.ACP_NODE_BIN ?? process.execPath;
    const shimText = fs.readFileSync(shim, "utf8");
    const match = SHIM_JS_RE.exec(shimText);
    if (match?.[1]) {
      const targetJs = path.resolve(path.dirname(shim), match[1].replace(/[\\/]/g, path.sep));
      if (fs.existsSync(targetJs)) {
        return { command: nodeBin, args: [targetJs, ...args] };
      }
    }
    const stem = /^(npm|npx)\.(cmd|bat)$/i.exec(path.win32.basename(shim))?.[1];
    if (stem) {
      const cliJs = path.resolve(path.dirname(shim), "node_modules", "npm", "bin", `${stem.toLowerCase()}-cli.js`);
      if (fs.existsSync(cliJs)) {
        return { command: nodeBin, args: [cliJs, ...args] };
      }
    }
    throw new Error(`Cannot resolve shell-free JS entrypoint from Windows shim: ${shim}`);
  }
  // Never the bare name: a full path that cannot exist fails with ENOENT the way a missing program always has.
  if (bare) return { command: windowsSystem32Path(path.win32.join("acp-not-on-path", command)), args };

  return { command, args };
}

export const HOST_LEAKED_ENV_VARS = [
  "ELECTRON_RUN_AS_NODE",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION"
] as const;

/**
 * The environment for a program the daemon starts. The daemon's own ACP_* settings stay out: they would point another
 * daemon, such as one an agent runs while working on this repository, at the data and config of this one.
 */
export function childEnv(extra?: Record<string, string>, drop?: Iterable<string>): NodeJS.ProcessEnv {
  const excluded = new Set<string>(HOST_LEAKED_ENV_VARS);
  for (const name of drop ?? []) excluded.add(name.toUpperCase());
  excluded.delete("CLAUDE_CONFIG_DIR");
  excluded.delete("CODEX_HOME");
  for (const name of Object.keys(extra ?? {})) excluded.add(name.toUpperCase());

  const inherited = Object.entries(process.env).filter(([name]) => {
    const upperName = name.toUpperCase();
    return !upperName.startsWith("ACP_") && !excluded.has(upperName);
  });
  return { ...Object.fromEntries(inherited), ...extra };
}

/**
 * Our processes until their pipes are closed. On Windows an orphan only knows its parent's PID, which may have been
 * reused, so the parent's lifetime decides whether the orphan is ours.
 */
const spawned = new Map<number, { startedAt: number; exitedAt: number | null }>();

export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const resolved = resolveExecutable(command, args, { cwd: options.cwd });
  const entry = { startedAt: Date.now(), exitedAt: null as number | null };
  const child = spawn(resolved.command, resolved.args, {
    cwd: options.cwd,
    env: options.env ?? childEnv(),
    stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    shell: false,
    windowsHide: true
  });
  // A process that exits early closes the pipe; its exit code carries the error.
  child.stdin?.on("error", () => {}).end(options.stdin);
  const { pid } = child;
  if (pid) {
    spawned.set(pid, entry);
    child.once("exit", () => { entry.exitedAt = Date.now(); });
    child.once("close", () => { if (spawned.get(pid) === entry) spawned.delete(pid); });
  }
  return child;
}

const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;

export class ProcessError extends Error {
  /** reason: the exit code, a spawn error code, "timeout", "stopped" or "output too large". */
  constructor(command: string, readonly reason: string, readonly stdout = "", readonly stderr = "") {
    super(`Command failed (${reason}): ${command}\n${stderr || stdout}`.trim());
  }
}

/**
 * Runs a command to its end and rejects with a ProcessError unless it exits with 0. Abort, timeout and overflow kill
 * the whole process tree, which execFile's own `signal` and `timeout` would not (they end only the direct child).
 */
export function runProcess(
  command: string,
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    maxOutputChars?: number;
    onPidAssigned?: (pid: number) => void;
    onSpawn?: (pid: number, child: ChildProcess) => void;
    onLine?: (line: string, stream: "stdout" | "stderr") => void;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const line = [command, ...args].join(" ");
    if (opts.signal?.aborted) return reject(new ProcessError(line, "stopped"));
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, { cwd: opts.cwd, env: opts.env, stdin: opts.stdin });
    } catch (err: unknown) {
      return reject(new ProcessError(line, (err as NodeJS.ErrnoException).code ?? (err as Error).message));
    }
    const output = { stdout: "", stderr: "" };
    let failure: string | null = null;
    let killing = false;

    const settle = (code: number | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (!failure && code === 0) resolve(output);
      else reject(new ProcessError(line, failure ?? String(code), output.stdout, output.stderr));
    };
    const kill = (reason: string) => {
      if (killing) return;
      killing = true;
      failure ??= reason;
      void killProcessTree(child.pid ?? 0)
        .catch((err: unknown) => console.error("[acp-core] killing a process failed:", err))
        .then(() => {
          // Not left to "close": it never comes if the kill failed or a descendant still holds the pipes.
          child.stdout!.destroy();
          child.stderr!.destroy();
          settle(null);
        });
    };
    const onAbort = () => kill("stopped");
    const timer = setTimeout(() => kill("timeout"), opts.timeoutMs);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    for (const name of ["stdout", "stderr"] as const) {
      const stream = child[name]!.setEncoding("utf8");
      stream.on("data", (text: string) => {
        output[name] += text;
        if (output.stdout.length + output.stderr.length > (opts.maxOutputChars ?? MAX_OUTPUT_CHARS)) kill("output too large");
      });
      const onLine = opts.onLine;
      if (onLine) {
        createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
          if (killing) return;
          try { onLine(line, name); } catch { kill("output observer failed"); }
        });
      }
    }
    if (opts.onSpawn) child.once("spawn", () => {
      if (killing) return;
      try { opts.onSpawn!(child.pid!, child); } catch { kill("spawn observer failed"); }
    });
    child.on("error", (err: NodeJS.ErrnoException) => { failure ??= err.code ?? err.message; });
    // While a kill is under way it settles the promise, once the whole tree is gone.
    child.once("close", (code) => { if (!killing) settle(code); });
    // Persist the PID before yielding, then let the spawn event confirm the launch.
    if (child.pid !== undefined && opts.onPidAssigned) {
      try { opts.onPidAssigned(child.pid); } catch { kill("PID observer failed"); }
    }
  });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return canSignal(pid);
}

// EPERM is what macOS answers for a group that is just ending. The wait and the check after it still catch a live one.
function throwUnlessGone(target: number, err: unknown): void {
  if ((err as NodeJS.ErrnoException).code !== "EPERM" && canSignal(target)) throw err;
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

/** When the process was created, in Unix milliseconds (whole seconds on POSIX). Null when that cannot be found out. */
export async function processStartTime(pid: number): Promise<number | null> {
  try {
    const [command, args] = process.platform === "win32"
      ? [windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command",
        `([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`]] as const
      : ["ps", ["-o", "lstart=", "-p", String(pid)]] as const;
    const { stdout } = await execFileAsync(command, args, {
      shell: false, windowsHide: true, timeout: 15_000, env: { ...process.env, LC_ALL: "C" }
    });
    const text = stdout.trim();
    const time = process.platform === "win32" ? Number(text || NaN) : Date.parse(text);
    return Number.isFinite(time) ? time : null;
  } catch {
    return null;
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

export async function waitForAllExits(pids: number[], timeoutMs: number): Promise<void> {
  const exited = await Promise.all(pids.map((pid) => waitForExit(pid, timeoutMs)));
  const alive = pids.filter((_, index) => !exited[index]);
  if (alive.length > 0) throw new Error(`Process ${alive.join(", ")} did not exit after taskkill`);
}

/** The processes `taskkill` reports as ended: the first number of each line, whatever the language of Windows. */
export function killedPids(output: string): number[] {
  return output.split("\n").flatMap((line) => line.match(/\d+/)?.map(Number) ?? []);
}

async function killWindowsTree(pid: number): Promise<void> {
  if (!isProcessAlive(pid)) return;
  let report = "";
  try {
    // Keep the parent alive until taskkill has identified its descendants. It is slow on a busy machine.
    ({ stdout: report } = await execFileAsync(windowsSystem32Path("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      shell: false, windowsHide: true, timeout: 5000
    }));
  } catch (err) {
    if (isProcessAlive(pid)) throw err;
    report = (err as { stdout?: string }).stdout ?? "";
  }
  // Windows ends a process some time after taskkill returns, and a descendant can outlast its parent.
  await waitForAllExits([...new Set([pid, ...killedPids(report)])], 2000);
}

/** taskkill finds nothing once the parent is gone. Children of an earlier or later process with the same PID are not ours. */
async function killOrphans(parentPid: number, from: number, until: number): Promise<void> {
  const { stdout } = await execFileAsync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command",
    `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${parentPid}' | ForEach-Object { ` +
      "'{0} {1}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }"],
  { shell: false, windowsHide: true, timeout: 15_000 });
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    const [pid, createdAt] = line.split(" ").map(Number);
    // The clocks differ by a few milliseconds.
    if (createdAt! >= from - 100 && createdAt! <= until + 100) await killWindowsTree(pid!);
  }
}

/**
 * Ends what a finished run left behind. A leftover working in the worktree keeps Windows from deleting it.
 * ponytail: on Windows only direct children are found; a Job Object would be needed for orphans of orphans.
 */
export async function killLeftovers(pid: number, startedAt: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") return killOrphans(pid, startedAt, Date.now());
  // Only the group: the leader has exited, so its bare PID may already belong to someone else.
  if (canSignal(-pid)) await killProcessTree(pid);
}

// shortcut: Windows uses taskkill /PID /T /F for <2s tree kill instead of a native Win32 Job Object addon;
// upgrade to JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE if hard-crashed daemons ever leak orphan grandchildren before startup reconciliation.
export async function killProcessTree(pid: number, graceMs = 600): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === "win32") {
    const own = spawned.get(pid);
    if (own && (own.exitedAt !== null || !isProcessAlive(pid))) return killOrphans(pid, own.startedAt, own.exitedAt ?? Date.now());
    return killWindowsTree(pid);
  }

  // A detached POSIX group may still contain descendants after its leader exits.
  const target = canSignal(-pid) ? -pid : pid;
  if (!canSignal(target)) return;
  try {
    process.kill(target, "SIGTERM");
  } catch (err) {
    throwUnlessGone(target, err);
  }
  if (await waitForExit(target, Math.min(Math.max(graceMs, 0), 1000))) return;

  let refused = false;
  try {
    process.kill(target, "SIGKILL");
  } catch (err) {
    throwUnlessGone(target, err);
    refused = true;
  }
  // Refused: the leader may be long gone, so only the whole group can tell whether anything is left.
  if (!(await waitForExit(refused ? target : pid, 800))) throw new Error(`Process ${pid} did not exit after SIGKILL`);
}
