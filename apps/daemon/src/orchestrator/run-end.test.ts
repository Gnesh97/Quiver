import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { killProcessTree } from "@acp/core";
import type { ProviderMembershipConfig } from "@acp/shared";
import { cleanup, setup } from "./merge-queue.test.setup.js";
import type { ProviderPool } from "./provider-pool.js";
import { RunOrchestrator } from "./run-orchestrator.js";

vi.mock("@acp/core", async (original) => {
  const core = await original<typeof import("@acp/core")>();
  return { ...core, killProcessTree: vi.fn(core.killProcessTree) };
});

afterEach(cleanup);

type Harness = Awaited<ReturnType<typeof setup>>;

/** Holds every capture until release() is called. */
function gate(h: Harness) {
  let release!: () => void;
  const open = new Promise<void>((resolve) => { release = resolve; });
  const real = h.checkpoints.capture.bind(h.checkpoints);
  const capture = vi.spyOn(h.checkpoints, "capture").mockImplementation(async (input) => { await open; return real(input); });
  return { release, reached: () => vi.waitFor(() => expect(capture).toHaveBeenCalled(), { timeout: 20_000 }) };
}

describe("while a finished run's files are saved", () => {
  it("does not signal the process that has already exited", async () => {
    const h = await setup({ agent: () => "", withCheckpoints: true });
    const held = gate(h);
    const { task } = await h.orchestrator.startTask(h.workspace, "do it");
    await held.reached();
    vi.mocked(killProcessTree).mockClear();

    const stopped = h.orchestrator.stopTask(task.id);
    held.release();
    await stopped;

    expect(killProcessTree).not.toHaveBeenCalled();
  });

  it("keeps the account's slot until the outcome is handled", async () => {
    const h = await setup({ agent: () => "" });
    const held = gate(h);
    const calls: string[] = [];
    const membership = { id: "m1", adapter: "codex-cli", binary: process.execPath } as ProviderMembershipConfig;
    const pool = {
      select: () => ({ membership }), selectMembership: () => membership, getMembership: () => membership, quotaIdentity: () => "test-account",
      acquireSlot: () => calls.push("acquire"), releaseSlot: () => calls.push("release")
    } as unknown as ProviderPool;
    const orchestrator = new RunOrchestrator({
      repo: h.repo, worktreeManager: h.worktreeManager, dataDir: h.dataDir, providerPool: pool, checkpoints: h.checkpoints,
      resolveAdapter: () => ({
        id: "codex-cli", binary: process.execPath, capabilities: {},
        buildCommand: ({ cwd }: { cwd: string }) => ({ command: process.execPath, cwd, args: ["-e", ""] }),
        parseLine: (line: string) => ({ type: "run.output", summary: line, data: {}, highSignal: false })
      }) as never
    });

    const { task } = await orchestrator.startTask(h.workspace, "do it");
    await held.reached();
    expect(calls).toEqual(["acquire"]);
    held.release();
    await h.waitForStatus(task, "done");

    expect(calls).toEqual(["acquire", "release"]);
  });
});
