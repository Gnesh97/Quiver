import { describe, expect, it } from "vitest";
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

  it.skipIf(process.platform === "win32")("reads the PATH of a real shell", async () => {
    expect(await loginShellPath(process.platform, { ...process.env, SHELL: "/bin/sh" })).toContain("/bin");
  });
});
