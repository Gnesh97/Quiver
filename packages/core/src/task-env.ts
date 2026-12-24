import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const PORT_BASE = 42000;
const PORT_BLOCK = 10;

function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function blockIsFree(base: number): Promise<boolean> {
  for (let port = base; port < base + PORT_BLOCK; port++) {
    if (!(await canBind(port))) return false;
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
