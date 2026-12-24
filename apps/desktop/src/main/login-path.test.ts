import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loginShellPath } from "./login-path.js";

const timedOut = () => Object.assign(new Error("timed out"), { timedOut: true });

describe("loginShellPath", () => {
  it("reads PATH between markers and ignores shell banner noise", async () => {
    const exec = async () => "welcome!\n__ACP__/opt/homebrew/bin:/usr/bin__ACP__";
    expect(await loginShellPath("darwin", { SHELL: "/bin/zsh" }, exec)).toBe("/opt/homebrew/bin:/usr/bin");
  });

  it("returns null on win32 and when the shell fails", async () => {
    expect(await loginShellPath("win32", {}, async () => "x")).toBeNull();
    expect(await loginShellPath("linux", {}, async () => { throw new Error("no shell"); })).toBeNull();
  });

  it("retries without -i only when the interactive shell times out", async () => {
    const calls: string[] = [];
    const exec = async (_shell: string, args: string[], env: NodeJS.ProcessEnv) => {
      calls.push(args[0]!);
      expect(env.DISABLE_AUTO_UPDATE).toBe("true");
      if (args[0] === "-ilc") throw timedOut();
      return "__ACP__/bin__ACP__";
    };
    expect(await loginShellPath("linux", { SHELL: "/bin/bash" }, exec)).toBe("/bin");
    expect(calls).toEqual(["-ilc", "-lc"]);
    calls.length = 0;
    expect(await loginShellPath("linux", {}, async (_s, args) => { calls.push(args[0]!); throw timedOut(); })).toBeNull();
    expect(calls).toEqual(["-ilc", "-lc"]);
  });

  it.skipIf(process.platform === "win32")("does not wait for a background process of the profile, nor kill it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shell-"));
    const shell = path.join(dir, "shell");
    fs.writeFileSync(shell, `#!/bin/sh\nprintf '__ACP__/from/script__ACP__'\nsleep 30 &\necho $! > "${dir}/pid"\n`, { mode: 0o755 });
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
