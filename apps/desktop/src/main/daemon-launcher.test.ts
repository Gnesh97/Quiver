import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonConnectionInfo } from "@acp/shared";
import { ensureDaemonRunning, stopDaemon, type ConnectionStore } from "./daemon-launcher.js";

// Stands in for the daemon: token on stdin, port in runtime.json, a lock against a second instance.
const FAKE_DAEMON = `
  import fs from "node:fs"; import http from "node:http"; import path from "node:path";
  const dir = process.env.ACP_DATA_DIR;
  let token = ""; for await (const chunk of process.stdin) token += chunk;
  fs.writeFileSync(path.join(dir, "daemon.lock"), String(process.pid), { flag: "wx" });
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.ACP_TEST_START_DELAY ?? 0)));
  if (process.env.ACP_TEST_START_ERROR) throw new Error(process.env.ACP_TEST_START_ERROR);
  const server = http.createServer((req, res) => {
    const ok = req.headers.authorization === "Bearer " + token;
    const status = !ok ? 401 : req.url === "/api/shutdown" ? Number(process.env.ACP_TEST_SHUTDOWN_STATUS ?? 200) : 200;
    if (status === 0) return;
    res.writeHead(status).end(JSON.stringify(ok ? { ok, pid: process.pid, version: "1.0.0" } : { error: "Unauthorized" }));
    if (req.url === "/api/shutdown" && status === 200) setTimeout(() => {
      fs.rmSync(path.join(dir, "daemon.lock"));
      process.exit(0);
    }, 50);
  }).listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(dir, "runtime.json"),
    JSON.stringify({ port: server.address().port, pid: process.pid, startedAt: new Date().toISOString() })));
  fs.writeFileSync(path.join(dir, "path.txt"), process.env.PATH ?? "");
  setTimeout(() => process.exit(0), 60_000);
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) await cleanups.pop()!();
});

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const lockedBy = (dataDir: string) => Number(fs.readFileSync(path.join(dataDir, "daemon.lock"), "utf8"));

/** Something else that listens on a local port. Returns the port and the Authorization headers it was sent. */
async function otherServer(onRequest: (res: http.ServerResponse) => void) {
  const received: (string | undefined)[] = [];
  const server = http.createServer((req, res) => { received.push(req.headers.authorization); onRequest(res); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as AddressInfo).port, received };
}

/** An executable that starts node as a child and waits for it, as version managers do. */
function nodeShim(dir: string): string {
  const shim = path.join(dir, process.platform === "win32" ? "shim.exe" : "shim");
  if (process.platform === "win32") {
    const source = String.raw`using System; using System.Diagnostics; class Shim { static int Main(string[] a) {
      var p = Process.Start(new ProcessStartInfo(@"${process.execPath}", "\"" + String.Join("\" \"", a) + "\"") { UseShellExecute = false });
      p.WaitForExit(); return p.ExitCode; } }`;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -TypeDefinition $env:SHIM_SOURCE -OutputAssembly $env:SHIM_PATH -OutputType ConsoleApplication"],
    { env: { ...process.env, SHIM_SOURCE: source, SHIM_PATH: shim }, windowsHide: true });
  } else {
    fs.writeFileSync(shim, `#!/bin/sh\n"${process.execPath}" "$@"\nexit $?\n`, { mode: 0o755 });
  }
  return shim;
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-launch-"));
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir);
  const entry = path.join(dir, "daemon.mjs");
  fs.writeFileSync(entry, FAKE_DAEMON);
  cleanups.push(() => {
    if (isAlive(lockedBy(dataDir))) process.kill(lockedBy(dataDir));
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

  it("starts the daemon with the login shell PATH", async () => {
    for (const loginPath of ["/opt/homebrew/bin", null]) {
      const { dataDir, entry } = setup();
      await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, async () => loginPath);
      await vi.waitFor(() => expect(fs.readFileSync(path.join(dataDir, "path.txt"), "utf8")).toBe(loginPath ?? process.env.PATH));
    }
  });

  it("names the running daemon when its token is lost", async () => {
    const { dataDir, entry } = setup();
    const { pid } = await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, undefined, { pollIntervalMs: 30 });
    await expect(ensureDaemonRunning(dataDir, entry, memoryStore(), 700, undefined, undefined, {
      requestTimeoutMs: 300, otherDaemonTimeoutMs: 500, pollIntervalMs: 30
    })).rejects.toThrow(new RegExp(`PID ${pid}`));
  });

  it("leaves no daemon without a known token behind when the start takes too long", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    vi.stubEnv("ACP_TEST_START_DELAY", "20000");
    await expect(ensureDaemonRunning(dataDir, entry, store, 1200, undefined, undefined, { pollIntervalMs: 30 })).rejects.toThrow(/Timed out/);
    expect(store.saved).toBeNull();
    await vi.waitFor(() => expect(isAlive(lockedBy(dataDir))).toBe(false), { timeout: 5000 });
    // The real daemon takes over the lock of a dead process itself.
    fs.rmSync(path.join(dataDir, "daemon.lock"));
    vi.stubEnv("ACP_TEST_START_DELAY", "0");
    expect((await ensureDaemonRunning(dataDir, entry, store, 30_000, undefined, undefined, { pollIntervalMs: 30 })).pid).toBe(lockedBy(dataDir));
  });

  it("reports why the daemon stopped while starting, and keeps it in the log", async () => {
    const { dataDir, entry } = setup();
    const logFile = path.join(dataDir, "daemon.log");
    fs.writeFileSync(logFile, "from an earlier start\n");
    vi.stubEnv("ACP_TEST_START_ERROR", "providers.yaml is broken");
    const error = await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, undefined, {
      requestTimeoutMs: 300, otherDaemonTimeoutMs: 300, pollIntervalMs: 30
    }).then(() => null, (err: Error) => err);
    expect(error?.message).toMatch(/exit code 1[^]*providers\.yaml is broken/);
    expect(error?.message).toContain(logFile);
    expect(error?.message).not.toMatch(/earlier start|Timed out|\n\s+at /);
    expect(fs.readFileSync(logFile, "utf8")).toMatch(/earlier start[^]*providers\.yaml is broken/);
  });

  it("stops the daemon when its token cannot be saved", async () => {
    const { dataDir, entry } = setup();
    const store: ConnectionStore = { load: () => null, save: () => { throw new Error("disk full"); } };
    await expect(ensureDaemonRunning(dataDir, entry, store, 30_000, undefined, undefined, { pollIntervalMs: 30 })).rejects.toThrow(/disk full/);
    await vi.waitFor(() => expect(isAlive(lockedBy(dataDir))).toBe(false), { timeout: 5000 });
  });

  it("never sends the token to the port of a stale or planted runtime.json", async () => {
    const { dataDir, entry } = setup();
    const planted = await otherServer((res) => res.end(JSON.stringify({ ok: true, pid: process.pid })));
    fs.writeFileSync(path.join(dataDir, "runtime.json"),
      JSON.stringify({ port: planted.port, pid: process.pid, startedAt: new Date().toISOString() }));
    vi.stubEnv("ACP_TEST_START_DELAY", "400");
    const { pid, port } = await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, undefined, { pollIntervalMs: 30 });
    expect({ pid, planted: port === planted.port }).toEqual({ pid: lockedBy(dataDir), planted: false });
    expect(planted.received).toEqual([]);
  });

  it("finds the daemon behind a shim that starts node as another process", async () => {
    const { dataDir, entry } = setup();
    vi.stubEnv("ACP_NODE_BIN", nodeShim(path.dirname(entry)));
    expect((await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, undefined, { pollIntervalMs: 30 })).pid).toBe(lockedBy(dataDir));
  });

  it("does not wait forever for a saved connection that accepts requests but never answers", async () => {
    const { dataDir, entry } = setup();
    const silent = await otherServer(() => {});
    const store = memoryStore();
    store.saved = { port: silent.port, pid: process.pid, startedAt: new Date().toISOString(), token: "a".repeat(64), outdated: false };
    expect((await ensureDaemonRunning(dataDir, entry, store, 30_000, undefined, undefined, { requestTimeoutMs: 300, pollIntervalMs: 30 })).pid).toBe(lockedBy(dataDir));
  });

  it("keeps a daemon of another version while it is busy, and says so", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    vi.stubEnv("ACP_TEST_SHUTDOWN_STATUS", "409");
    const old = await ensureDaemonRunning(dataDir, entry, store, 30_000, undefined, undefined, { pollIntervalMs: 30 });
    expect(old.outdated).toBe(false);
    expect(await ensureDaemonRunning(dataDir, entry, store, 30_000, "1.0.0", undefined, { pollIntervalMs: 30 })).toEqual(old);
    expect(await ensureDaemonRunning(dataDir, entry, store, 30_000, "2.0.0", undefined, { pollIntervalMs: 30 })).toEqual({ ...old, outdated: true });
    expect(await stopDaemon(old)).toEqual({ stopped: false, status: 409 });
    expect(isAlive(old.pid)).toBe(true);
    // Saved, the flag would survive the replacement.
    expect(store.saved).toEqual(old);
  });

  it("reports a daemon that runs on after an unanswered shutdown request instead of asking to end it", async () => {
    const { dataDir, entry } = setup();
    vi.stubEnv("ACP_TEST_SHUTDOWN_STATUS", "0");
    const daemon = await ensureDaemonRunning(dataDir, entry, memoryStore(), 30_000, undefined, undefined, { pollIntervalMs: 30 });
    expect(await stopDaemon(daemon, { requestTimeoutMs: 300 })).toEqual({ stopped: false, status: null });
    expect(isAlive(daemon.pid)).toBe(true);
  });

  it("takes a refused connection for a stopped daemon, even when its PID is in use again", async () => {
    const server = http.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const gone = { port, pid: process.pid, startedAt: new Date().toISOString(), token: "a".repeat(64), outdated: false };
    expect(await stopDaemon(gone, { requestTimeoutMs: 250 })).toEqual({ stopped: true, status: null });
  });

  it("replaces an idle daemon of another version", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    const old = await ensureDaemonRunning(dataDir, entry, store, 30_000, undefined, undefined, { pollIntervalMs: 30 });
    const next = await ensureDaemonRunning(dataDir, entry, store, 30_000, "2.0.0", undefined, { pollIntervalMs: 30 });
    expect(isAlive(old.pid)).toBe(false);
    expect(next).toMatchObject({ pid: lockedBy(dataDir), outdated: false });
    expect(next.pid).not.toBe(old.pid);
    expect(store.saved).toEqual(next);
  });

  it("connects two apps that start at the same moment to the same daemon", async () => {
    const { dataDir, entry } = setup();
    const store = memoryStore();
    const [a, b] = await Promise.all([ensureDaemonRunning(dataDir, entry, store), ensureDaemonRunning(dataDir, entry, store)]);
    expect(a).toEqual(b);
  });
});
