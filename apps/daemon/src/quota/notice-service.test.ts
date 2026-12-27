import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ProvidersConfigLoader } from "@acp/core";
import type { QuotaWindow, WsServerMessage } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { ProviderPool } from "../orchestrator/provider-pool.js";
import { NoticeService } from "./notice-service.js";

const start = "2026-06-15T12:00:00.000Z";
const cleanup: (() => void)[] = [];

function fixture() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(start);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-notices-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, "providers.yaml");
  const codexHome = path.join(dir, "codex-a");
  fs.mkdirSync(codexHome);
  const writeConfig = (home: string, aliasHome = codexHome) => fs.writeFileSync(cfg, `version: 1
quota: { criticalRatio: 0.75, minHeadroomGain: 0.2 }
memberships:
  - { id: claude, adapter: claude-code, label: Claude, binary: claude, priority: 1, windowLimit: 4, windowDurationSec: 3600 }
  - { id: codex, adapter: codex-cli, label: Codex, binary: codex, priority: 2, codexHome: ${JSON.stringify(home)} }
  - { id: codex-alias, adapter: codex-cli, label: Codex Alias, binary: codex, priority: 3, codexHome: ${JSON.stringify(aliasHome)} }
errorRules: {}
`);
  writeConfig(codexHome);
  function boot() {
    const db = openDatabase(path.join(dir, "test.sqlite"));
    runMigrations(db);
    const repo = new DaemonRepository(db);
    const loader = new ProvidersConfigLoader(cfg);
    const pool = new ProviderPool(repo, loader);
    const messages: WsServerMessage[] = [];
    const service = new NoticeService(repo, pool, (msg) => messages.push(msg));
    pool.setOnUpdated((state) => service.refresh(state.membershipId));
    service.refreshAll();
    function stop() {
      service.close();
      loader.close();
      if (db.open) db.close();
    }
    cleanup.push(stop);
    return { pool, repo, loader, messages, service, stop };
  }
  return { boot, dir, writeConfig };
}

function warning(options: Partial<QuotaWindow> = {}): QuotaWindow {
  return { window: "five_hour", observedAt: new Date().toISOString(), status: "warning", usedRatio: null, resetsAt: null, ...options };
}

afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.useRealTimers();
});

it("dismiss survives restart but not the next window", () => {
  const f = fixture();
  const first = f.boot();
  first.pool.observeQuota("claude", [warning()]);
  const [old] = first.service.list();
  const dismissed = first.service.dismiss(old!.id);
  expect(dismissed).toMatchObject({ id: old!.id, status: "dismissed", revision: old!.revision + 1 });
  expect(first.service.dismiss(old!.id)).toEqual(dismissed);
  first.stop();

  const second = f.boot();
  expect(second.service.list()).toEqual([dismissed]);
  vi.advanceTimersByTime(3_600_000);
  expect(second.service.list()).toEqual([]);
  expect(second.messages).toContainEqual({ kind: "quota.notice.updated", ...dismissed, status: "cleared", revision: dismissed.revision + 1 });
  second.pool.observeQuota("claude", [warning()]);
  const [next] = second.service.list();
  expect(next).toMatchObject({ status: "warning", endsAt: "2026-06-15T14:00:00.000Z" });
  expect(next!.id).not.toBe(old!.id);
  expect(() => second.service.dismiss(old!.id)).toThrow();
  expect(second.service.list()).toEqual([next]);
});

it("does not slide a missing reset on repeated samples", () => {
  const f = fixture().boot();
  f.pool.observeQuota("claude", [warning({ usedRatio: 0.25 })]);
  const [initial] = f.service.list();
  expect(initial).toMatchObject({ endsAt: "2026-06-15T13:00:00.000Z", status: "warning" });
  const dismissed = f.service.dismiss(initial!.id);
  f.messages.length = 0;
  vi.advanceTimersByTime(2_700_000);
  f.pool.observeQuota("claude", [warning()]);
  expect(f.service.list()).toEqual([dismissed]);
  expect(f.messages).toEqual([]);
  vi.advanceTimersByTime(900_000);
  expect(f.messages).toEqual([{ kind: "quota.notice.updated", ...dismissed, status: "cleared", revision: dismissed.revision + 1 }]);
  expect(f.service.list()).toEqual([]);
  expect(f.pool.quotaSignalsFor("claude")).toEqual([]);
});

it("carries a dismissal and its ID when an estimated reset is corrected", () => {
  const f = fixture().boot();
  f.pool.observeQuota("claude", [warning()]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);
  vi.advanceTimersByTime(600_000);
  f.pool.observeQuota("claude", [warning({ resetsAt: "2026-06-15T14:00:00.000Z" })]);
  const corrected = { ...dismissed, endsAt: "2026-06-15T14:00:00.000Z", revision: dismissed.revision + 1 };
  expect(f.service.list()).toEqual([corrected]);
  expect(f.messages).toContainEqual({ kind: "quota.notice.updated", ...corrected });
  vi.advanceTimersByTime(3_000_000);
  f.pool.observeQuota("claude", [warning()]);
  expect(f.service.list()).toEqual([corrected]);

  f.pool.observeQuota("claude", [warning({ resetsAt: "2026-06-15T15:00:00.000Z" })]);
  const [next] = f.service.list();
  expect(next).toMatchObject({ status: "warning", endsAt: "2026-06-15T15:00:00.000Z" });
  expect(next!.id).not.toBe(corrected.id);
});

it("does not reopen an expired window from a delayed report without a reset", () => {
  const f = fixture().boot();
  f.pool.observeQuota("claude", [warning({ resetsAt: "2026-06-15T13:00:00.000Z" })]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);
  vi.advanceTimersByTime(3_600_000);
  expect(f.service.list()).toEqual([]);
  f.pool.observeQuota("claude", [warning({ observedAt: "2026-06-15T12:59:00.000Z" })]);
  expect(f.service.list()).toEqual([]);

  f.pool.observeQuota("claude", [warning()]);
  expect(f.service.list()).toMatchObject([{ status: "warning", endsAt: "2026-06-15T14:00:00.000Z" }]);
  expect(f.service.list()[0]!.id).not.toBe(dismissed.id);
});

it("keeps weekly and local windows independent", () => {
  const f = fixture().boot();
  f.pool.observeQuota("claude", [warning({ window: "weekly" })]);
  for (let turn = 0; turn < 3; turn++) f.pool.recordWindowUsage("claude");
  const [local, weekly] = f.service.list();
  expect(local).toMatchObject({ window: "local", endsAt: "2026-06-15T13:00:00.000Z", status: "warning" });
  expect(weekly).toMatchObject({ window: "weekly", endsAt: "2026-06-22T12:00:00.000Z", status: "warning" });
  const dismissed = f.service.dismiss(weekly!.id);
  expect(f.service.list()).toEqual([local, dismissed]);
  f.pool.recordWindowUsage("claude");
  // The fourth turn fills the local window, so it only supplies a limit anchor.
  expect(f.repo.models.listNotices().map((notice) => notice.window).sort()).toEqual(["local", "weekly"]);
  expect(f.service.list()).toEqual([dismissed]);
  const target = { accountId: "claude", model: "claude-haiku-5-5", reasoningEffort: "low" } as const;
  expect(f.pool.checkTarget(target, "lead")).toBe("limited");
  f.pool.resetCooldown("claude");
  expect(f.service.list()).toEqual([]);
  expect(f.messages).toContainEqual({ kind: "quota.notice.updated", ...dismissed, status: "cleared", revision: dismissed.revision + 1 });
  expect(f.pool.checkTarget(target, "lead")).toBe("limited");
});

it("keeps the window anchor at a hard limit and restores the dismissal if a warning follows", () => {
  const f = fixture().boot();
  f.pool.observeQuota("claude", [warning()]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);
  vi.advanceTimersByTime(600_000);
  f.pool.observeQuota("claude", [warning({ status: "exhausted" })]);
  expect(f.service.list()).toEqual([]);
  expect(f.repo.models.listNotices()).toMatchObject([{ endsAt: dismissed.endsAt }]);
  expect(f.pool.checkTarget({ accountId: "claude", model: "claude-haiku-5-5", reasoningEffort: "low" }, "lead")).toBe("limited");
  vi.advanceTimersByTime(600_000);
  f.pool.observeQuota("claude", [warning()]);
  expect(f.service.list()).toEqual([{ ...dismissed, revision: dismissed.revision + 2 }]);
  f.pool.observeQuota("claude", [warning({ observedAt: start, status: "ok" })]);
  expect(f.service.list()[0]?.revision).toBe(dismissed.revision + 2);
});

it("clears notices when a Codex account is rebound", () => {
  const config = fixture();
  const f = config.boot();
  const sample = warning({ resetsAt: "2026-06-15T14:00:00.000Z" });
  f.pool.observeQuota("codex", [sample]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);
  const newHome = path.join(config.dir, "codex-b");
  fs.mkdirSync(newHome);
  config.writeConfig(newHome);
  f.loader.reload();
  f.pool.syncConfig();
  f.service.refreshAll();
  expect(f.service.list()).toEqual([]);
  expect(f.messages).toContainEqual({ kind: "quota.notice.updated", ...dismissed, status: "cleared", revision: dismissed.revision + 1 });
  f.pool.observeQuota("codex", [sample]);
  const [next] = f.service.list();
  expect(next).toMatchObject({ status: "warning", accountId: "codex" });
  expect(next!.id).not.toBe(dismissed.id);
});

it("keeps the first fresh report after an alias home is retargeted", () => {
  const config = fixture();
  const originalHome = path.join(config.dir, "codex-a");
  const aliasHome = path.join(config.dir, "alias");
  const newHome = path.join(config.dir, "codex-b");
  fs.mkdirSync(newHome);
  fs.symlinkSync(originalHome, aliasHome, "junction");
  config.writeConfig(originalHome, aliasHome);
  const f = config.boot();
  const sample = warning({ resetsAt: "2026-06-15T14:00:00.000Z" });
  f.pool.observeQuota("codex-alias", [sample]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);

  fs.rmSync(aliasHome);
  fs.symlinkSync(newHome, aliasHome, "junction");
  f.pool.observeQuota("codex-alias", [sample]);
  const [current] = f.service.list();
  expect(current).toMatchObject({ accountId: "codex-alias", status: "warning" });
  expect(current!.id).not.toBe(dismissed.id);
});

it("shares dismissal when aliases of a Codex account report the same reset", () => {
  const f = fixture().boot();
  const firstWindow = warning({ resetsAt: "2026-06-15T14:00:00.000Z" });
  f.pool.observeQuota("codex", [firstWindow]);
  f.service.dismiss(f.service.list()[0]!.id);
  f.pool.observeQuota("codex-alias", [firstWindow]);
  expect(f.service.list()).toMatchObject([
    { accountId: "codex", status: "dismissed" },
    { accountId: "codex-alias", status: "dismissed" }
  ]);

  vi.advanceTimersByTime(7_200_000);
  const secondWindow = warning({ resetsAt: "2026-06-15T16:00:00.000Z" });
  f.pool.observeQuota("codex", [secondWindow]);
  f.pool.observeQuota("codex-alias", [secondWindow]);
  const current = f.service.list();
  expect(current.map((notice) => notice.status)).toEqual(["warning", "warning"]);
  f.service.dismiss(current.find((notice) => notice.accountId === "codex-alias")!.id);
  expect(f.service.list()).toEqual(current.map((notice) => ({ ...notice, status: "dismissed", revision: notice.revision + 1 })));
  expect(f.repo.models.listNotices()).toHaveLength(2);
});

it("shares an estimated reset across verified Codex aliases until a real reset is reported", () => {
  const f = fixture().boot();
  f.pool.observeQuota("codex", [warning()]);
  const dismissed = f.service.dismiss(f.service.list()[0]!.id);

  vi.advanceTimersByTime(600_000);
  f.pool.observeQuota("codex-alias", [warning()]);
  expect(f.service.list()).toMatchObject([
    { accountId: "codex", endsAt: dismissed.endsAt, status: "dismissed" },
    { accountId: "codex-alias", endsAt: dismissed.endsAt, status: "dismissed" }
  ]);

  vi.advanceTimersByTime(600_000);
  f.pool.observeQuota("codex-alias", [warning({ resetsAt: "2026-06-15T20:00:00.000Z" })]);
  expect(f.service.list()).toMatchObject([
    { accountId: "codex", id: dismissed.id, endsAt: "2026-06-15T20:00:00.000Z", status: "dismissed" },
    { accountId: "codex-alias", endsAt: "2026-06-15T20:00:00.000Z", status: "dismissed" }
  ]);

  f.pool.observeQuota("codex", [warning({ resetsAt: "2026-06-15T21:00:00.000Z" })]);
  expect(f.service.list()).toMatchObject([
    { accountId: "codex-alias", endsAt: "2026-06-15T20:00:00.000Z", status: "dismissed" },
    { accountId: "codex", endsAt: "2026-06-15T21:00:00.000Z", status: "warning" }
  ]);
});

it.each(["missing-a", "missing-b"])("keeps unverified Codex homes independent when the other path is %s", (alias) => {
  const config = fixture();
  config.writeConfig(path.join(config.dir, "missing-a"), path.join(config.dir, alias));
  const f = config.boot();
  const sample = warning({ resetsAt: "2026-06-15T14:00:00.000Z" });
  f.pool.observeQuota("codex", [sample]);
  f.pool.observeQuota("codex-alias", [sample]);
  f.service.dismiss(f.service.list().find((notice) => notice.accountId === "codex")!.id);
  expect(f.service.list().find((notice) => notice.accountId === "codex-alias")?.status).toBe("warning");
});
