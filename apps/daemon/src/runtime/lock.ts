import fs from "node:fs";
import path from "node:path";
import type { RuntimeInfo } from "@acp/shared";
import { isProcessAlive } from "@acp/core";

export function acquireDaemonLock(dataDir: string): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, "daemon.lock");
  // Register before checking the lock so concurrent stale-lock recovery cannot overwrite a live PID.
  const claimPath = fs.mkdtempSync(path.join(dataDir, `daemon.lock.${process.pid}.claim-`));
  try {
    for (const name of fs.readdirSync(dataDir)) {
      if (name === path.basename(claimPath)) continue;
      const claim = /^daemon\.lock\.(\d+)\.claim-/.exec(name);
      if (claim && isProcessAlive(Number(claim[1]))) {
        throw new Error(`Daemon already running or starting (PID ${claim[1]})`);
      }
    }
    if (fs.existsSync(lockPath)) {
      const existingPid = Number(fs.readFileSync(lockPath, "utf8").trim());
      if (existingPid > 0 && isProcessAlive(existingPid)) {
        throw new Error(`Daemon already running (PID ${existingPid})`);
      }
    }
    fs.writeFileSync(lockPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
  } finally {
    fs.rmdirSync(claimPath);
  }
}

export function writeRuntimeInfo(dataDir: string, info: RuntimeInfo): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, "runtime.json");
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function cleanupDaemonFiles(dataDir: string): void {
  for (const name of ["runtime.json", "daemon.lock"]) {
    try {
      fs.unlinkSync(path.join(dataDir, name));
    } catch {
      // Ignore already-deleted files
    }
  }
}
