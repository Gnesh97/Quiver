import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDaemon } from "./index.js";
import { DagScheduler } from "./orchestrator/dag-scheduler.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startDaemon", () => {
  it("wakes queued DAG tasks every 30s until shutdown", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-daemon-"));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const tickAll = vi.spyOn(DagScheduler.prototype, "tickAll");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const signals = ["SIGINT", "SIGTERM"] as const;
    const before = signals.map((signal) => process.listeners(signal));

    await startDaemon({ dataDir, port: 0 });
    const startup = tickAll.mock.calls.length;
    vi.advanceTimersByTime(30_000);
    expect(tickAll.mock.calls.length).toBe(startup + 1);

    // Called directly: emitting the signal would also reach the test runner's handlers.
    (process.listeners("SIGTERM").at(-1) as () => void)();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    vi.advanceTimersByTime(60_000);
    expect(tickAll.mock.calls.length).toBe(startup + 1);

    signals.forEach((signal, i) => {
      for (const listener of process.listeners(signal)) {
        if (!before[i]!.includes(listener)) process.removeListener(signal, listener);
      }
    });
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }, 30_000);
});
