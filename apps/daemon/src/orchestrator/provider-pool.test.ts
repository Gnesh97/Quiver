import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAdapter } from "@acp/adapters";
import { ProvidersConfigLoader } from "@acp/core";
import type { ProviderState } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "./provider-pool.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-pool-"));
  tmpDirs.push(dir);
  const cfgPath = path.join(dir, "providers.yaml");
  fs.writeFileSync(
    cfgPath,
    `version: 1\ndefaultCooldownSec: 60\nmaxHandoffs: 2\nmemberships:\n` +
      `  - { id: m1, adapter: codex-cli, label: M1, binary: codex, priority: 1, concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 600, enabled: true }\n` +
      `  - { id: m2, adapter: claude-code, label: M2, binary: claude, priority: 2, concurrencyLimit: 2, windowLimit: 10, windowDurationSec: 600, enabled: true }\n` +
      `errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }\n`,
    "utf8"
  );
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const loader = new ProvidersConfigLoader(cfgPath);
  const close = () => {
    db.close();
    loader.close();
  };
  return { pool: new ProviderPool(repo, loader), close };
}

describe("ProviderPool", () => {
  it("selects by priority, skips cooled-down memberships, and supports manual reset", () => {
    const { pool, close } = setup();

    expect(pool.selectMembership()?.id).toBe("m1");
    expect(pool.selectMembership({ adapterFilter: "claude-code" })?.id).toBe("m2");
    expect(pool.selectMembership({ excludeIds: new Set(["m1"]) })?.id).toBe("m2");
    pool.markCooldown("m1", 120, "429 limit");
    expect(pool.selectMembership()?.id).toBe("m2");
    expect(pool.getFallbackOrder("m1")).toEqual(["m2"]);

    pool.resetCooldown("m1");
    expect(pool.selectMembership()?.id).toBe("m1");
    close();
  });

  it("keeps the previous status when a health check only times out", async () => {
    const { pool, close } = setup();
    const probes = ["codex-cli", "claude-code"].map((id) => vi.spyOn(getAdapter(id), "healthCheck"));
    probes.forEach((probe) => probe.mockResolvedValue({ ok: true, version: "1", error: null }));
    await pool.runHealthChecks();
    probes[0]!.mockResolvedValue({ ok: false, version: null, error: "slow", timedOut: true });
    probes[1]!.mockResolvedValue({ ok: false, version: null, error: "missing" });

    const states = await pool.runHealthChecks();
    expect(states.map((state) => [state.membershipId, state.healthStatus])).toEqual([["m1", "healthy"], ["m2", "unavailable"]]);
    probes.forEach((probe) => probe.mockRestore());
    close();
  });

  it("enforces concurrency slots and notifies a late-bound listener", () => {
    const { pool, close } = setup();
    const updates: ProviderState[] = [];
    pool.setOnUpdated((state) => updates.push(state));

    pool.acquireSlot("m1");
    expect(pool.selectMembership()?.id).toBe("m2");
    pool.releaseSlot("m1");
    expect(pool.selectMembership()?.id).toBe("m1");
    expect(updates.map((s) => s.activeRuns)).toEqual([1, 0]);
    close();
  });

  it("gives a slot back when acquiring it fails", () => {
    const { pool, close } = setup();
    pool.setOnUpdated(() => { throw new Error("listener"); });
    expect(() => pool.acquireSlot("m1")).toThrow("listener");
    expect(pool.selectMembership()?.id).toBe("m1");
    close();
  });

  it("skips a membership whose unexpired usage window is exhausted", () => {
    const { pool, close } = setup();
    for (let i = 0; i < 10; i++) {
      pool.acquireSlot("m1");
      pool.releaseSlot("m1");
    }
    expect(pool.selectMembership()?.id).toBe("m2");
    close();
  });

  it("skips a membership marked unavailable", () => {
    const { pool, close } = setup();
    pool.markUnavailable("m1", "ENOENT");
    expect(pool.getState("m1")?.healthStatus).toBe("unavailable");
    expect(pool.selectMembership()?.id).toBe("m2");
    close();
  });
});
