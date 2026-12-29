import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  childEnv, isProcessAlive, killProcessTree, processStartTime, resolveExecutable, runProcess,
  spawnProcess, killedPids, waitForAllExits, windowsPowerShellPath, windowsSystem32Path
} from "./process-tree.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

describe("processStartTime", () => {
  it("tells when a process was created, and null for one that does not exist", async () => {
    const before = Date.now();
    const child = spawnProcess(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: os.tmpdir() });
    const closed = once(child, "close");
    try {
      const time = await processStartTime(child.pid!);
      expect(time).toBeGreaterThanOrEqual(before - 2000);
      expect(time).toBeLessThanOrEqual(Date.now() + 2000);
    } finally {
      child.kill();
      await closed;
    }
    expect(await processStartTime(2 ** 30)).toBeNull();
  });
});

describe("childEnv", () => {
  it("strips inherited host settings case-insensitively and keeps account directories", () => {
    const hostNames = [
      "ELECTRON_RUN_AS_NODE", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID",
      "CLAUDE_EFFORT", "claude_code_messaging_socket"
    ];
    try {
      for (const name of hostNames) vi.stubEnv(name, "host");
      vi.stubEnv("CLAUDE_CONFIG_DIR", "claude-profile");
      vi.stubEnv("CODEX_HOME", "codex-profile");
      const env = childEnv(undefined, ["claude_config_dir", "CODEX_HOME"]);
      expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: "claude-profile", CODEX_HOME: "codex-profile" });
      const names = Object.keys(env).map((name) => name.toUpperCase());
      for (const name of hostNames) expect(names).not.toContain(name.toUpperCase());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps explicit host settings even when dropped by name", () => {
    vi.stubEnv("CLAUDECODE", "host");
    try {
      const env = childEnv({ claudeCode: "explicit" }, ["CLAUDECODE"]);
      expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "CLAUDECODE"))
        .toEqual([["claudeCode", "explicit"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the daemon's own settings from what it starts, but not the values meant for it", async () => {
    vi.stubEnv("ACP_CONFIG_DIR", "daemon");
    vi.stubEnv("GNSH_OTHER", "inherited");
    try {
      const env = childEnv({ ACP_PORT: "42000" });
      expect(env).toMatchObject({ GNSH_OTHER: "inherited", ACP_PORT: "42000" });
      expect(env).not.toHaveProperty("ACP_CONFIG_DIR");
      // Also without an explicit env.
      const { stdout } = await runProcess(process.execPath, ["-p", "process.env.ACP_CONFIG_DIR + process.env.GNSH_OTHER"],
        { cwd: os.tmpdir(), timeoutMs: 60_000 });
      expect(stdout.trim()).toBe("undefinedinherited");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("drops inherited names case-insensitively", () => {
    vi.stubEnv("Anthropic_Api_Key", "inherited");
    try {
      const env = childEnv(undefined, new Set(["ANTHROPIC_API_KEY"]));
      expect(Object.keys(env).map((name) => name.toUpperCase())).not.toContain("ANTHROPIC_API_KEY");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lets extra win over inherited and dropped names without duplicate casings", () => {
    vi.stubEnv("claude_config_dir", "inherited");
    vi.stubEnv("anthropic_api_key", "inherited");
    try {
      const env = childEnv(
        { CLAUDE_CONFIG_DIR: "profile", ANTHROPIC_API_KEY: "explicit" },
        ["Anthropic_Api_Key"]
      );
      expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "CLAUDE_CONFIG_DIR"))
        .toEqual([["CLAUDE_CONFIG_DIR", "profile"]]);
      expect(Object.entries(env).filter(([name]) => name.toUpperCase() === "ANTHROPIC_API_KEY"))
        .toEqual([["ANTHROPIC_API_KEY", "explicit"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("Windows system paths", () => {
  it.each([
    { env: { SystemRoot: "D:\\Windows", SYSTEMROOT: "E:\\Win", windir: "C:\\Windows" }, root: "D:\\Windows" },
    { env: { SYSTEMROOT: "E:\\Win" }, root: "E:\\Win" },
    { env: { windir: "F:\\Win" }, root: "F:\\Win" },
    { env: { WINDIR: "G:\\Win" }, root: "G:\\Win" },
    { env: { sYsTeMrOoT: "H:\\Win" }, root: "H:\\Win" },
    { env: {}, root: "C:\\Windows" }
  ])("resolves tools under $root", ({ env, root }) => {
    expect(windowsSystem32Path("taskkill.exe", env)).toBe(root + "\\System32\\taskkill.exe");
    expect(windowsPowerShellPath(env)).toBe(root + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });
});

describe("ProcessTreeManager", () => {
  it("kills parent and spawned grandchild within 2 seconds without zombies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-proc-"));
    tmpDirs.push(dir);
    const pidFile = path.join(dir, "child.pid");
    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;

    const proc = spawnProcess(process.execPath, ["-e", script], { cwd: os.tmpdir() });
    let childPid: number | undefined;
    try {
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(proc.pid).toBeDefined();
      expect(isProcessAlive(proc.pid!)).toBe(true);
      expect(isProcessAlive(childPid)).toBe(true);

      const start = Date.now();
      await killProcessTree(proc.pid!, 400);
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(2000);
      expect(isProcessAlive(proc.pid!)).toBe(false);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      // Clean up the known fixture PIDs even if the tree-kill assertion fails.
      const pids = [childPid, proc.pid].filter((pid): pid is number => pid !== undefined);
      for (const pid of pids) {
        if (isProcessAlive(pid)) process.kill(pid, "SIGTERM");
      }
      const deadline = Date.now() + 800;
      while (pids.some(isProcessAlive) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  });

  it("kills a grandchild that outlived its parent and holds its pipes, but no process of a stranger", async () => {
    // detached: node ends its other children on Windows when it exits. On POSIX it would move the child out of the group.
    const orphaning = (stdio: string) => `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ${JSON.stringify(stdio)}, detached: process.platform === "win32" });
      child.unref();
      console.log(child.pid);
    `;
    const start = async (stdio: string) => {
      const proc = spawnProcess(process.execPath, ["-e", orphaning(stdio)], { cwd: os.tmpdir() });
      const exited = once(proc, "exit");
      const closed = once(proc, "close");
      const [pid] = await once(proc.stdout!.setEncoding("utf8"), "data") as [string];
      await exited;
      return { proc, closed, orphan: Number(pid) };
    };
    const held = await start("inherit");
    const released = await start("ignore");
    try {
      await released.closed;
      expect(isProcessAlive(held.orphan)).toBe(true);
      await killProcessTree(held.proc.pid!);
      expect(isProcessAlive(held.orphan)).toBe(false);
      await held.closed;
      if (process.platform === "win32") {
        // Its pipes are closed, so the PID may by now stand for anybody's process.
        await killProcessTree(released.proc.pid!);
        expect(isProcessAlive(released.orphan)).toBe(true);
      }
    } finally {
      for (const { orphan } of [held, released]) if (isProcessAlive(orphan)) process.kill(orphan, "SIGKILL");
    }
  }, 40_000);

  // macOS answers EPERM, not ESRCH, for a group whose last processes have exited but are not yet collected.
  it.runIf(process.platform !== "win32")("takes EPERM for a group that is just ending as ended", async () => {
    const child = spawnProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: os.tmpdir() });
    const closed = once(child, "close");
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      kill(pid, signal);
      if (signal === "SIGTERM") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return true;
    });
    try {
      await killProcessTree(child.pid!);
    } finally {
      spy.mockRestore();
      child.kill("SIGKILL");
    }
    await closed;
  });

  // A helper that another user owns refuses both signals, and its leader may be gone already.
  it.runIf(process.platform !== "win32")("reports a group that refuses to be killed after its leader has exited", async () => {
    const leader = spawnProcess(process.execPath, ["-e",
      'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).unref()'],
    { cwd: os.tmpdir() });
    await once(leader, "close");
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== 0) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return kill(pid, signal);
    });
    try {
      await expect(killProcessTree(leader.pid!)).rejects.toThrow("did not exit");
    } finally {
      spy.mockRestore();
      kill(-leader.pid!, "SIGKILL");
    }
  });

  it("resolves Windows .exe directly and unwraps npm/pnpm .cmd shims shell-free", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shim-"));
    tmpDirs.push(dir);
    const exePath = path.join(dir, "tool.exe");
    fs.writeFileSync(exePath, "");
    const direct = resolveExecutable("tool", ["--flag"], {
      platform: "win32",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      lookupBinary: () => [exePath]
    });
    expect(direct).toEqual({ command: exePath, args: ["--flag"] });

    const scriptPath = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, "// mock entrypoint\n");
    const cmdPath = path.join(dir, "codex.cmd");
    fs.writeFileSync(
      cmdPath,
      '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      "utf8"
    );
    const unwrapped = resolveExecutable("codex", ["exec", "--json"], {
      platform: "win32",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      lookupBinary: () => [cmdPath]
    });
    expect(unwrapped).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [scriptPath, "exec", "--json"]
    });
  });

  it("unwraps %~dp0 shims and rejects unsupported Windows scripts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shim-"));
    tmpDirs.push(dir);
    const scriptPath = path.join(dir, "entry.mjs");
    fs.writeFileSync(scriptPath, "// mock entrypoint\n");
    const cmdPath = path.join(dir, "tool.cmd");
    const options = { platform: "win32" as const, nodeBin: process.execPath, lookupBinary: () => [cmdPath] };
    fs.writeFileSync(cmdPath, 'node "%~dp0\\entry.mjs" %*\r\n');
    expect(resolveExecutable("tool", ["hello & world"], options)).toEqual({
      command: process.execPath,
      args: [scriptPath, "hello & world"]
    });
    fs.writeFileSync(cmdPath, '@echo off\r\necho unsupported\r\n');
    expect(() => resolveExecutable("tool", [], options)).toThrow(/shell-free JS entrypoint/);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
  });
});

describe("resolveExecutable on Windows", () => {
  const cwd = path.join(os.tmpdir(), "untrusted");
  const planted = path.join(cwd, "gh.exe");
  const installed = path.join(os.tmpdir(), "bin", "gh.exe");
  const resolve = (hits: string[]) => resolveExecutable("gh", [], { platform: "win32", cwd, lookupBinary: () => hits });

  it.each([
    ["npm", "test", "NPM_CLI_JS"],
    ["npx", "vitest", "NPX_CLI_JS"]
  ])("unwraps modern %s.cmd without a shell", (stem, arg, variable) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shim-"));
    tmpDirs.push(dir);
    const shim = path.join(dir, stem + ".cmd");
    const cliJs = path.join(dir, "node_modules", "npm", "bin", stem + "-cli.js");
    fs.writeFileSync(shim,
      `SET "${variable}=%~dp0\\node_modules\\npm\\bin\\${stem}-cli.js"\r\n` +
      `"%NODE_EXE%" "%${variable}%" %*\r\n`
    );
    const nodeBin = "C:\\Program Files\\nodejs\\node.exe";
    const options = { platform: "win32" as const, nodeBin, lookupBinary: () => [shim] };
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "");
    expect(resolveExecutable(stem, [arg], options)).toEqual({ command: nodeBin, args: [cliJs, arg] });
  });

  it("unwraps the literal entrypoint in legacy npm.cmd", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shim-"));
    tmpDirs.push(dir);
    const shim = path.join(dir, "npm.cmd");
    const cliJs = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    fs.mkdirSync(path.dirname(cliJs), { recursive: true });
    fs.writeFileSync(cliJs, "");
    fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n');
    expect(resolveExecutable(shim, ["test"], { platform: "win32", nodeBin: process.execPath }))
      .toEqual({ command: process.execPath, args: [cliJs, "test"] });
  });

  it("rejects npm.cmd without a sibling npm-cli.js", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shim-"));
    tmpDirs.push(dir);
    const shim = path.join(dir, "npm.cmd");
    fs.writeFileSync(shim, '"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n');
    expect(() => resolveExecutable(shim, [], { platform: "win32" })).toThrow(/shell-free JS entrypoint/);
  });

  it("never runs a program that lies in the working directory", () => {
    expect(resolve([planted, path.join(cwd, "bin", "gh.exe"), installed]).command).toBe(installed);
    expect(resolve([planted]).command).toContain("acp-not-on-path");
  });

  it("never leaves a bare name to be searched for", () => {
    for (const hits of [[], [".\\gh.exe"], ["gh.exe"]]) {
      const { command } = resolve(hits);
      expect(path.win32.isAbsolute(command) && command.includes("acp-not-on-path"), command).toBe(true);
    }
  });

  it("reports an unresolved program as a missing one", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      await expect(runProcess("no-such-program", [], { cwd, timeoutMs: 1000 })).rejects.toMatchObject({ reason: "ENOENT" });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("runProcess", () => {
  const run = (script: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    runProcess(process.execPath, ["-e", script], { cwd: os.tmpdir(), timeoutMs: 60_000, ...opts });

  it("returns both streams, and carries them in the error of a failure", async () => {
    expect(await run("console.log('out'); console.error('err')")).toEqual({ stdout: "out\n", stderr: "err\n" });
    await expect(run("console.log('out'); process.exitCode = 3")).rejects.toMatchObject({ reason: "3", stdout: "out\n", message: expect.stringContaining("out") });
  });

  it("observes the spawn and complete lines while retaining both streams on failure", async () => {
    const observations: string[] = [];
    let pid: number | undefined;
    const result = runProcess(process.execPath, ["-e",
      `process.stdout.write("first\\r");setTimeout(() => {process.stdout.write("\\nlast");process.stderr.write(String(process.pid)+"\\n");process.exitCode=3}, 30)`
    ], {
      cwd: os.tmpdir(), timeoutMs: 60_000,
      onSpawn: (childPid) => { pid = childPid; observations.push("spawn"); },
      onLine: (line, stream) => observations.push(`${stream} ${line}`)
    });
    await expect(result).rejects.toMatchObject({ reason: "3", stdout: "first\r\nlast", stderr: expect.stringMatching(/^\d+\n$/) });
    expect(pid).toBeGreaterThan(0);
    expect(observations[0]).toBe("spawn");
    expect(observations.filter((entry) => entry.startsWith("stdout"))).toEqual(["stdout first", "stdout last"]);
    expect(observations.filter((entry) => entry.startsWith("stderr"))).toEqual([`stderr ${pid}`]);
  });

  it("ends a process that times out, is stopped or prints too much, and reports one that never started", async () => {
    const hang = "setInterval(() => {}, 1000)";
    await expect(run(hang, { timeoutMs: 300 })).rejects.toMatchObject({ reason: "timeout" });
    await expect(run(hang, { signal: AbortSignal.timeout(300) })).rejects.toMatchObject({ reason: "stopped" });
    await expect(run(hang, { signal: AbortSignal.abort() })).rejects.toMatchObject({ reason: "stopped" });
    await expect(run(`process.stdout.write("x".repeat(17 * 1024 * 1024)); ${hang}`)).rejects.toMatchObject({ reason: "output too large" });
    await expect(runProcess("definitely-not-installed-xyz", [], { cwd: os.tmpdir(), timeoutMs: 60_000 })).rejects.toMatchObject({ reason: "ENOENT" });
  }, 40_000);

  it("settles even when the process cannot be killed", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(run("setTimeout(() => {}, 12000)", { timeoutMs: 300 })).rejects.toMatchObject({ reason: "timeout" });
      expect(log).toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      log.mockRestore();
    }
  }, 40_000);
});

describe("killedPids", () => {
  it("reads the process that ended from each line of taskkill, in any language", () => {
    expect(killedPids(
      "SUCCESS: The process with PID 812 (child process of PID 440) has been terminated.\r\n" +
      "BAŞARILI: PID değeri 440 olan işlem (PID 4 alt işlemi) sonlandırıldı.\r\n"
    )).toEqual([812, 440]);
    expect(killedPids("")).toEqual([]);
  });
});

describe("waitForAllExits", () => {
  it("names the processes that are still alive at the deadline", async () => {
    // This process is certainly alive; the other number is above any process id.
    await expect(waitForAllExits([process.pid, 2 ** 30], 50)).rejects.toThrow(`Process ${process.pid} did not exit`);
    await expect(waitForAllExits([2 ** 30], 50)).resolves.toBeUndefined();
  });
});
