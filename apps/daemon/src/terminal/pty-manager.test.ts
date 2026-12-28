import { describe, expect, it, vi } from "vitest";
import { isProcessAlive } from "@acp/core";
import { PtyTerminalManager } from "./pty-manager.js";

describe("PtyTerminalManager", () => {
  it("spawns a shell, computes output without echo false positives, and enforces 1-per-task / 4-total caps", async () => {
    const mgr = new PtyTerminalManager();
    expect(mgr.isActive).toBe(false);
    vi.stubEnv("ACP_DATA_DIR", "private-to-the-daemon");
    let out = "";
    try {
      const session = mgr.createSession(
        "task_1",
        process.cwd(),
        (chunk) => {
          out += chunk;
        },
        () => {}
      );
      const cmd = process.platform === "win32" ? "echo ('ACP_' + 'PTY_OK' + $env:ACP_DATA_DIR + '.')\r" : "printf '%s%s%s.\\n' ACP_ PTY_OK \"$ACP_DATA_DIR\"\n";
      const promptDeadline = Date.now() + 15000;
      while (!/[>$#]\s*$/.test(out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")) && Date.now() < promptDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      mgr.write(session.id, cmd);
      const deadline = Date.now() + 15000;
      while (!/ACP_PTY_OK.*\./.test(out) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(out).toContain("ACP_PTY_OK.");
      expect(mgr.isActive).toBe(true);
      expect(() => mgr.createSession("task_1", process.cwd(), () => {}, () => {})).toThrow(/per task|already active/i);
      mgr.createSession("task_2", process.cwd(), () => {}, () => {});
      mgr.createSession("task_3", process.cwd(), () => {}, () => {});
      mgr.createSession("task_4", process.cwd(), () => {}, () => {});
      expect(() => mgr.createSession("task_5", process.cwd(), () => {}, () => {})).toThrow(/limit|maximum/i);
    } finally {
      vi.unstubAllEnvs();
      mgr.killAll();
      expect(mgr.isActive).toBe(false);
    }
  }, 35000);

  it("ends a task's terminals and waits for them to exit", async () => {
    const mgr = new PtyTerminalManager();
    const exited: string[] = [];
    try {
      mgr.createSession("task_a", process.cwd(), () => {}, () => exited.push("a"));
      mgr.createSession("task_b", process.cwd(), () => {}, () => exited.push("b"));
      await mgr.killByTask("task_a");
      expect(exited).toEqual(["a"]);
      expect(mgr.isActive).toBe(true);
    } finally {
      mgr.killAll();
    }
  }, 35000);

  it.skipIf(process.platform === "win32")("terminates background jobs when forced shutdown runs on Unix", async () => {
    const mgr = new PtyTerminalManager();
    const exited: string[] = [];
    let out = "";
    let bgPid = 0;
    try {
      const session = mgr.createSession(
        "task_bg",
        process.cwd(),
        (chunk) => {
          out += chunk;
        },
        () => exited.push("bg")
      );
      const promptDeadline = Date.now() + 15000;
      while (!/[>$#]\s*$/.test(out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")) && Date.now() < promptDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      mgr.write(session.id, `trap '' HUP; "${process.execPath}" -e "setInterval(() => {}, 1000)" & echo "BG_PID=$!"\n`);
      const pidDeadline = Date.now() + 15000;
      while (!/BG_PID=(\d+)/.test(out) && Date.now() < pidDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const match = /BG_PID=(\d+)/.exec(out);
      expect(match?.[1]).toBeTruthy();
      bgPid = Number(match![1]);
      expect(isProcessAlive(bgPid)).toBe(true);

      await mgr.killByTask("task_bg", 300);
      expect(exited).toEqual(["bg"]);
      const exitDeadline = Date.now() + 3000;
      while (isProcessAlive(bgPid) && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(isProcessAlive(bgPid)).toBe(false);
    } finally {
      mgr.killAll();
      if (bgPid) {
        try {
          process.kill(bgPid, "SIGKILL");
        } catch {
          // Already exited
        }
      }
    }
  }, 35000);
});
