import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import pty, { type IPty } from "node-pty";
import { childEnv } from "@acp/core";

const execFileAsync = promisify(execFile);

/** Walks `ppid` links and process groups from `rootPids` so forced Unix shutdown also ends background jobs. */
async function unixDescendantPids(rootPids: number[]): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,pgid="], { shell: false, timeout: 5_000 });
    const rows = stdout.split(/\r?\n/).flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
      if (!match) return [];
      const pid = Number(match[1]);
      if (pid <= 1 || pid === process.pid) return [];
      return [{ pid, ppid: Number(match[2]), pgid: Number(match[3]) }];
    });
    const roots = new Set(rootPids.filter((pid) => pid > 1 && pid !== process.pid));
    const found = new Set<number>(roots);
    const groups = new Set<number>();
    for (const row of rows) {
      if (roots.has(row.pid) && row.pgid > 1) groups.add(row.pgid);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (found.has(row.pid)) continue;
        if (found.has(row.ppid) || (row.pgid > 1 && groups.has(row.pgid))) {
          found.add(row.pid);
          if (row.pgid > 1) groups.add(row.pgid);
          changed = true;
        }
      }
    }
    for (const root of roots) found.delete(root);
    return [...found];
  } catch {
    return [];
  }
}

const MAX_PTY_PER_TASK = 1;
const MAX_PTY_TOTAL = 4;

export interface PtySessionHandle {
  id: string;
  taskId: string;
  cwd: string;
}

export class PtyTerminalManager {
  private readonly sessions = new Map<string, { taskId: string; term: IPty }>();
  /** Every shell that has not exited yet, also one that kill() already dropped from the sessions. */
  private readonly running = new Map<Promise<void>, { taskId: string; term: IPty }>();

  get isActive(): boolean {
    return this.sessions.size > 0;
  }

  createSession(
    taskId: string,
    cwd: string,
    onData: (data: string) => void,
    onExit: (exitCode: number) => void
  ): PtySessionHandle {
    let taskCount = 0;
    for (const s of this.sessions.values()) {
      if (s.taskId === taskId) taskCount++;
    }
    if (taskCount >= MAX_PTY_PER_TASK) {
      throw new Error(`Terminal session already active for task ${taskId} (max ${MAX_PTY_PER_TASK} per task)`);
    }
    if (this.sessions.size >= MAX_PTY_TOTAL) {
      throw new Error(`Maximum concurrent PTY sessions reached (${MAX_PTY_TOTAL})`);
    }
    const id = `pty_${crypto.randomUUID().slice(0, 8)}`;
    const shell = process.platform === "win32" ? "powershell.exe" : (process.env.SHELL ?? "/bin/bash");
    const args = process.platform === "win32" ? ["-NoLogo"] : [];
    const term = pty.spawn(shell, args, {
      name: "xterm-256color",
      cols: 100,
      rows: 24,
      cwd,
      env: childEnv()
    });
    term.onData(onData);
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => { exited = resolve; });
    this.running.set(exit, { taskId, term });
    term.onExit(({ exitCode }) => {
      this.running.delete(exit);
      exited();
      this.sessions.delete(id);
      onExit(exitCode);
    });
    this.sessions.set(id, { taskId, term });
    return { id, taskId, cwd };
  }

  write(id: string, data: string): void {
    this.sessions.get(id)?.term.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      this.sessions.get(id)?.term.resize(Math.floor(cols), Math.floor(rows));
    }
  }

  kill(id: string): void {
    const entry = this.sessions.get(id);
    if (!entry) return;
    this.sessions.delete(id);
    try {
      entry.term.kill();
    } catch {
      // Ignore already exited PTY
    }
  }

  /** A shell holds its folder open on Windows, so this waits for the exit, but at most 10 s: a shell killed while it starts takes seconds to exit. */
  async killByTask(taskId: string, graceMs = 5_000): Promise<void> {
    for (const [id, session] of this.sessions) if (session.taskId === taskId) this.kill(id);
    const pending = [...this.running].filter(([, entry]) => entry.taskId === taskId);
    if (pending.length === 0) return;
    const allExited = Promise.all(pending.map(([exit]) => exit));
    const wait = (ms: number): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([
        allExited.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), ms);
        })
      ]).finally(() => clearTimeout(timer));
    };
    if (await wait(graceMs)) return;
    if (process.platform !== "win32") {
      const alive = pending.filter(([exit]) => this.running.has(exit));
      if (alive.length > 0) {
        const descendants = await unixDescendantPids(alive.map(([, { term }]) => term.pid));
        for (const pid of descendants) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore already exited descendant
          }
        }
        for (const [exit, { term }] of alive) {
          if (!this.running.has(exit)) continue;
          try {
            term.kill("SIGKILL");
          } catch {
            // Ignore already exited PTY
          }
        }
      }
    }
    await wait(Math.max(10_000 - graceMs, 2_000));
  }

  killAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }
}
