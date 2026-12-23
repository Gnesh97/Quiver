import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isProcessAlive, killProcessTree, resolveExecutable, spawnProcess } from "./process-tree.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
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
