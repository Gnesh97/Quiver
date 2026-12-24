import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginShellPath } from "./login-path.js";

describe("loginShellPath", () => {
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("reads PATH between markers and ignores shell banner noise", async () => {
    const exec = async () => "welcome!\n__ACP__/opt/homebrew/bin:/usr/bin__ACP__";
    expect(await loginShellPath("darwin", { SHELL: "/bin/zsh" }, exec)).toBe("/opt/homebrew/bin:/usr/bin");
  });

  it("returns null on win32 and when the shell fails", async () => {
    expect(await loginShellPath("win32", {}, async () => "x")).toBeNull();
    expect(await loginShellPath("linux", {}, async () => { throw new Error("no shell"); })).toBeNull();
  });

  it("asks both kinds of shell at once and prefers the interactive one", async () => {
    const calls: string[] = [];
    let release = () => {};
    const exec = async (_shell: string, args: string[], env: NodeJS.ProcessEnv) => {
      calls.push(args[0]!);
      expect(env.DISABLE_AUTO_UPDATE).toBe("true");
      if (args[0] === "-ilc") await new Promise<void>((resolve) => { release = resolve; });
      return `__ACP__/from${args[0]}__ACP__`;
    };
    const result = loginShellPath("linux", { SHELL: "/bin/bash" }, exec);
    expect(calls.sort()).toEqual(["-ilc", "-lc"]);
    release();
    expect(await result).toBe("/from-ilc");
  });

  it("falls back to the shell without -i when the interactive one hangs or fails", async () => {
    const exec = async (_shell: string, args: string[]) => {
      if (args[0] === "-ilc") throw new Error("timed out");
      return "__ACP__/bin__ACP__";
    };
    expect(await loginShellPath("linux", { SHELL: "/bin/bash" }, exec)).toBe("/bin");
  });

  it.skipIf(process.platform === "win32")("gives up on a profile that hangs or prints without end after one timeout", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shell-"));
    try {
      for (const [body, maxMs] of [["sleep 30", 8000], ["exec yes", 4000]] as const) {
        const shell = path.join(dir, "shell");
        fs.writeFileSync(shell, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        const start = Date.now();
        expect(await loginShellPath("linux", { ...process.env, SHELL: shell })).toBeNull();
        expect(Date.now() - start).toBeLessThan(maxMs);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("does not wait for a background process of the profile, nor kill it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shell-"));
    const shell = path.join(dir, "shell");
    fs.writeFileSync(shell, `#!/bin/sh\n[ "$1" = -ilc ] || exit 1\nprintf '__ACP__/from/script__ACP__'\nsleep 30 &\necho $! > "${dir}/pid"\n`, { mode: 0o755 });
    const start = Date.now();
    expect(await loginShellPath("linux", { ...process.env, SHELL: shell })).toBe("/from/script");
    expect(Date.now() - start).toBeLessThan(4000);
    await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "pid"), "utf8")).toMatch(/\d/));
    // Throws if the process is gone.
    process.kill(Number(fs.readFileSync(path.join(dir, "pid"), "utf8")));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")("reads the PATH of a real shell", async () => {
    expect(await loginShellPath(process.platform, { ...process.env, SHELL: "/bin/sh" })).toContain("/bin");
  });
});
