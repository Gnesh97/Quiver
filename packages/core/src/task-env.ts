import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const PORT_BASE = 42000;
const PORT_BLOCK = 10;

const LOOPBACK = ["127.0.0.1", "::1"];

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    // A machine without IPv6 has no such address, so nothing can hold the port there.
    server.once("error", (err: NodeJS.ErrnoException) => resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT"));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** Windows lets us bind a loopback port that another server holds on all addresses; only connecting shows that one. */
function answers(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (result: boolean) => { socket.destroy(); resolve(result); };
    socket.once("connect", () => done(true)).once("error", () => done(false)).setTimeout(1000, () => done(true));
  });
}

async function blockIsFree(base: number): Promise<boolean> {
  for (let port = base; port < base + PORT_BLOCK; port++) {
    for (const host of LOOPBACK) {
      if (!(await canBind(port, host)) || (await answers(port, host))) return false;
    }
  }
  return true;
}

// The ports are not held after this returns; callers must pass handed-out bases as `reserved`.
export async function allocatePortBlock(reserved: number[]): Promise<number> {
  const taken = new Set(reserved);
  for (let base = PORT_BASE; base + PORT_BLOCK - 1 <= 65535; base += PORT_BLOCK) {
    if (!taken.has(base) && (await blockIsFree(base))) return base;
  }
  throw new Error("No free port block available");
}

export function buildTaskEnv(input: { taskId: string; portBase: number; dataDir: string }): Record<string, string> {
  const { taskId, portBase, dataDir } = input;
  // Absolute, because child processes run with the worktree as cwd.
  const testDb = path.resolve(dataDir, "tmp", taskId, "test.db");
  fs.mkdirSync(path.dirname(testDb), { recursive: true });
  return {
    PORT: String(portBase),
    ACP_PORT: String(portBase),
    ACP_PORT_END: String(portBase + PORT_BLOCK - 1),
    ACP_TASK_ID: taskId,
    ACP_TEST_DB: testDb
  };
}
