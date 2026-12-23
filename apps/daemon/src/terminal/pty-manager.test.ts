import { describe, expect, it } from "vitest";
import { PtyTerminalManager } from "./pty-manager.js";

describe("PtyTerminalManager", () => {
  it("spawns a shell, computes output without echo false positives, and enforces 1-per-task / 4-total caps", async () => {
    const mgr = new PtyTerminalManager();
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
      const cmd = process.platform === "win32" ? "echo ('ACP_' + 'PTY_OK')\r" : "printf '%s%s\\n' ACP_ PTY_OK\n";
      mgr.write(session.id, cmd);
      const deadline = Date.now() + 10000;
      while (!out.includes("ACP_PTY_OK") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(out).toContain("ACP_PTY_OK");
      expect(() => mgr.createSession("task_1", process.cwd(), () => {}, () => {})).toThrow(/per task|already active/i);
      mgr.createSession("task_2", process.cwd(), () => {}, () => {});
      mgr.createSession("task_3", process.cwd(), () => {}, () => {});
      mgr.createSession("task_4", process.cwd(), () => {}, () => {});
      expect(() => mgr.createSession("task_5", process.cwd(), () => {}, () => {})).toThrow(/limit|maximum/i);
    } finally {
      mgr.killAll();
    }
  }, 20000);
});
