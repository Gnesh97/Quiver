import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonConnectionInfo } from "@acp/shared";
import { ensureDaemonRunning, type ConnectionStore } from "./daemon-launcher.js";

// Stands in for the daemon: token on stdin, port in runtime.json, a lock against a second instance.
const FAKE_DAEMON = `
  import fs from "node:fs"; import http from "node:http"; import path from "node:path";
  const dir = process.env.ACP_DATA_DIR;
  let token = ""; for await (const chunk of process.stdin) token += chunk;
  fs.writeFileSync(path.join(dir, "daemon.lock"), String(process.pid), { flag: "wx" });
  const server = http.createServer((req, res) => {
    const ok = req.headers.authorization === "Bearer " + token;
    res.writeHead(ok ? 200 : 401).end(JSON.stringify(ok ? { ok, pid: process.pid } : { error: "Unauthorized" }));
  }).listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(dir, "runtime.json"),
    JSON.stringify({ port: server.address().port, pid: process.pid, startedAt: new Date().toISOString() })));
  setTimeout(() => process.exit(0), 60_000);
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-launch-"));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  const entry = path.join(dir, "daemon.mjs");
  fs.writeFileSync(entry, FAKE_DAEMON);
  cleanups.push(() => {
    process.kill(Number(fs.readFileSync(path.join(dataDir, "daemon.lock"), "utf8")));
    // Windows frees the working directory of a killed process a little later.
    return vi.waitFor(() => fs.rmSync(dir, { recursive: true, force: true }), { timeout: 8000, interval: 100 });
  });
  return { dataDir, entry };
}

function memoryStore(): ConnectionStore & { saved: DaemonConnectionInfo | null } {
  return { saved: null, load() { return this.saved; }, save(info) { this.saved = info; } };
}

describe("ensureDaemonRunning", { timeout: 30_000 }, () => {
  it("hands the daemon a token no file contains, and reconnects to it after an app restart", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    const first = await ensureDaemonRunning(dataDir, entry, store);
    expect(store.saved).toEqual(first);
    for (const name of fs.readdirSync(dataDir)) expect(fs.readFileSync(path.join(dataDir, name), "utf8")).not.toContain(first.token);
    // Reconnecting trusts only the store: a worker can write runtime.json and must not be sent the token.
    fs.rmSync(path.join(dataDir, "runtime.json"));
    expect(await ensureDaemonRunning(dataDir, entry, store)).toEqual(first);
  });

  it("names the running daemon when its token is lost", async () => {
    const { dataDir, entry } = setup();
    const { pid } = await ensureDaemonRunning(dataDir, entry, memoryStore());
    await expect(ensureDaemonRunning(dataDir, entry, memoryStore(), 1500)).rejects.toThrow(new RegExp(`PID ${pid}`));
  });

  it("connects two apps that start at the same moment to the same daemon", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    const [a, b] = await Promise.all([ensureDaemonRunning(dataDir, entry, store), ensureDaemonRunning(dataDir, entry, store)]);
    expect(a).toEqual(b);
  });
});
