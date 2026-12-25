import crypto from "node:crypto";
import pty, { type IPty } from "node-pty";
import { childEnv } from "@acp/core";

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
  private readonly running = new Map<Promise<void>, string>();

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
    this.running.set(exit, taskId);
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
  async killByTask(taskId: string): Promise<void> {
    for (const [id, session] of this.sessions) if (session.taskId === taskId) this.kill(id);
    const exits = [...this.running].filter(([, owner]) => owner === taskId).map(([exit]) => exit);
    if (exits.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(exits), new Promise((resolve) => { timer = setTimeout(resolve, 10_000); })]);
    clearTimeout(timer);
  }

  killAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
  }
}
