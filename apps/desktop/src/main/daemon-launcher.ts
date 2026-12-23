import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { RuntimeInfoSchema, type RuntimeInfo } from "@acp/shared";

async function checkHealth(info: RuntimeInfo): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
      headers: { Authorization: `Bearer ${info.token}` }
    });
    return res.ok;
  } catch {
    return false;
  }
}

function readRuntimeInfo(dataDir: string): RuntimeInfo | null {
  const file = path.join(dataDir, "runtime.json");
  if (!fs.existsSync(file)) return null;
  try {
    return RuntimeInfoSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export async function ensureDaemonRunning(dataDir: string, daemonEntry: string): Promise<RuntimeInfo> {
  const existing = readRuntimeInfo(dataDir);
  if (existing && (await checkHealth(existing))) {
    return existing;
  }

  const nodeBin = process.env.ACP_NODE_BIN ?? "node";
  const child = spawn(nodeBin, [daemonEntry], {
    cwd: path.resolve(dataDir, ".."),
    env: { ...process.env, ACP_DATA_DIR: dataDir },
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const info = readRuntimeInfo(dataDir);
    if (info && (await checkHealth(info))) return info;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for sidecar daemon to start");
}
