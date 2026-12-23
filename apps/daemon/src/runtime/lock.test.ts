import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireDaemonLock, cleanupDaemonFiles, writeRuntimeInfo } from "./lock.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe("Daemon lockfile & runtime.json", () => {
  it("reclaims stale PID lock, rejects live duplicate, and writes runtime.json atomically", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lock-"));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, "daemon.lock"), "999999", "utf8");

    acquireDaemonLock(dir);
    expect(() => acquireDaemonLock(dir)).toThrow(/already running/i);

    writeRuntimeInfo(dir, {
      port: 45123,
      token: "b".repeat(64),
      pid: process.pid,
      startedAt: new Date().toISOString()
    });
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "runtime.json"), "utf8")) as { port: number };
    expect(parsed.port).toBe(45123);
    expect(fs.readdirSync(dir).sort()).toEqual(["daemon.lock", "runtime.json"]);

    cleanupDaemonFiles(dir);
    expect(fs.existsSync(path.join(dir, "daemon.lock"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "runtime.json"))).toBe(false);
  });

  it("rejects another startup claim and reclaims a lock after an interrupted startup", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-lock-"));
    tmpDirs.push(dir);
    const liveClaim = fs.mkdtempSync(path.join(dir, `daemon.lock.${process.pid}.claim-`));
    expect(() => acquireDaemonLock(dir)).toThrow(/already running or starting/i);
    expect(fs.existsSync(path.join(dir, "daemon.lock"))).toBe(false);
    fs.rmdirSync(liveClaim);

    fs.mkdtempSync(path.join(dir, "daemon.lock.999999.claim-"));
    fs.writeFileSync(path.join(dir, "daemon.lock"), "999999", "utf8");
    acquireDaemonLock(dir);
    expect(fs.readFileSync(path.join(dir, "daemon.lock"), "utf8").trim()).toBe(String(process.pid));
    cleanupDaemonFiles(dir);
  });
});
