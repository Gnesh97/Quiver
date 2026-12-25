import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { allocatePortBlock, buildTaskEnv } from "./task-env.js";

describe("allocatePortBlock", () => {
  it("skips reserved bases", async () => {
    const first = await allocatePortBlock([]);
    const second = await allocatePortBlock([first]);
    expect(second - first).toBeGreaterThanOrEqual(10);
    expect((first - 42000) % 10).toBe(0);
  });

  it.each(["127.0.0.1", "0.0.0.0", "::1", "::"])("skips a block with a port already listening on %s", async (host) => {
    const first = await allocatePortBlock([]);
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(first + 3, host, resolve));
    try {
      // Not "a later block": a block that was busy for the first call may be free again by now.
      expect(await allocatePortBlock([])).not.toBe(first);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("buildTaskEnv", () => {
  it("builds port and test database variables and creates the directory", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-env-"));
    try {
      const db = path.join(dataDir, "tmp", "task-1", "test.db");
      expect(buildTaskEnv({ taskId: "task-1", portBase: 42010, dataDir })).toEqual({
        PORT: "42010", ACP_PORT: "42010", ACP_PORT_END: "42019", ACP_TASK_ID: "task-1", ACP_TEST_DB: db
      });
      expect(fs.statSync(path.dirname(db)).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
