import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive, killLeftovers, spawnProcess } from "./process-tree.js";

let left = 0;
afterEach(() => { if (left && isProcessAlive(left)) process.kill(left); });

describe("killLeftovers", () => {
  it("ends a process that a finished run left behind", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-left-"));
    // Like a tool's helper: started by the run, holding none of its pipes, still working in its folder afterwards.
    // On Windows only a detached child outlives a Node parent; elsewhere it must stay in the run's process group.
    const run = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", detached: process.platform === "win32" }); c.unref(); console.log(c.pid);`;
    const startedAt = Date.now();
    const child = spawnProcess(process.execPath, ["-e", run], { cwd: dir });
    let output = "";
    child.stdout!.on("data", (chunk) => { output += chunk; });
    await once(child, "close");
    left = Number(output.trim());
    expect(isProcessAlive(left)).toBe(true);

    await killLeftovers(child.pid!, startedAt);

    await vi.waitFor(() => expect(isProcessAlive(left)).toBe(false), { timeout: 10_000 });
    // Windows frees the folder a moment after the process ends, and rmSync does not retry "permission denied" itself.
    await vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 10_000, interval: 100 });
  }, 40_000);
});
