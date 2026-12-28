import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProvidersConfigLoader } from "@acp/core";
import { initialSelectionState, type ModelSelection, type ModelTarget } from "@acp/shared";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrate.js";
import { DaemonRepository } from "../db/repository.js";
import { activated, pickModel, workerChoice } from "./model-choice.js";
import { ProviderPool } from "./provider-pool.js";

const cleanups: Array<() => void> = [];
beforeEach(() => vi.setSystemTime(new Date("2026-09-10T12:00:00Z")));
afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) cleanups.pop()!();
});

const primary: ModelTarget = { accountId: "codex", model: "gpt-6-luna", reasoningEffort: "high" };
const fallback: ModelTarget = { accountId: "claude", model: "claude-haiku-5-5", reasoningEffort: "medium" };
const pinned = { mode: "pinned", primary, fallback } satisfies ModelSelection;
const auto = { mode: "auto" } satisfies ModelSelection;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-model-choice-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(path.join(dir, "acp.sqlite"));
  cleanups.push(() => db.close());
  runMigrations(db);
  const repo = new DaemonRepository(db);
  const workspace = repo.createWorkspace({ name: "Choice", rootPath: dir, mainBranch: "main" });
  const config = path.join(dir, "providers.yaml");
  const limits = "concurrencyLimit: 1, windowLimit: 10, windowDurationSec: 600, enabled: true";
  const home = `codexHome: ${JSON.stringify(dir)}`;
  fs.writeFileSync(config, `version: 1
memberships:
  - { id: codex, adapter: codex-cli, label: Codex, binary: codex, priority: 1, ${limits}, ${home} }
  - { id: alias, adapter: codex-cli, label: Alias, binary: codex, priority: 2, ${limits}, ${home} }
  - { id: claude, adapter: claude-code, label: Claude, binary: claude, priority: 3, ${limits} }
errorRules: { rate_limit: ["429"], auth: ["401"], transient: ["503"] }
`);
  const loader = new ProvidersConfigLoader(config);
  cleanups.push(() => loader.close());
  return { repo, workspace, pool: new ProviderPool(repo, loader) };
}

describe("workerChoice", () => {
  it("inherits the chat worker choice unless the task explicitly chooses Auto", () => {
    const { repo, workspace } = setup();
    const chat = repo.createChatSession({ workspaceId: workspace.id });
    const lead = { mode: "pinned", primary: fallback, fallback: null } satisfies ModelSelection;
    expect(repo.models.saveChat(chat.id, { ...initialSelectionState(lead), revision: 1 }, pinned, 0)).toBe(true);

    expect(workerChoice(repo, workspace.id, chat.id)).toEqual(pinned);
    expect(workerChoice(repo, workspace.id, chat.id, auto)).toEqual(auto);
    expect(workerChoice(repo, workspace.id)).toEqual(auto);
  });

  it("checks chat ownership even when a task explicitly chooses Auto", () => {
    const { repo, workspace } = setup();
    const chat = repo.createChatSession({ workspaceId: workspace.id });

    expect(() => workerChoice(repo, "other-project", chat.id, auto)).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => workerChoice(repo, workspace.id, "missing-chat")).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
  });
});

describe("pickModel", () => {
  it("waits for a busy Worker target while the Lead can use the same account", () => {
    const { pool } = setup();
    pool.acquireSlot(primary.accountId);
    const state = initialSelectionState(pinned);

    expect(pickModel(pool, state, "worker")).toMatchObject({ kind: "wait", target: primary, membership: { id: "codex" } });
    expect(pickModel(pool, state, "lead")).toMatchObject({ kind: "ready", slot: "primary", target: primary });
  });

  it("rejects a stored target when its allowed efforts change", () => {
    const { pool } = setup();
    pool.setModelEfforts({ "codex-cli": { "gpt-6-luna": ["low"] } });
    const state = initialSelectionState(pinned);

    expect(() => pickModel(pool, state, "spec")).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    expect(pickModel(undefined, { ...state, nextSelection: auto }, "spec")).toEqual({ kind: "auto" });
    expect(() => pickModel(undefined, state, "spec")).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });

  it("stays on the chosen fallback after the primary recovers", () => {
    const { pool } = setup();
    const state = initialSelectionState(pinned);
    const pick = pickModel(pool, state, "worker", primary.accountId);
    expect(pick).toMatchObject({ kind: "ready", slot: "fallback", target: fallback, membership: { id: "claude" } });
    if (pick.kind !== "ready") throw new Error("Expected the backup to be ready");

    const next = activated(state, pick);
    expect(pickModel(pool, next, "worker")).toEqual(pick);
    expect(pickModel(pool, next, "worker", fallback.accountId)).toEqual({ kind: "pause" });
  });

  it("skips a pending target that shares the exhausted account's quota", () => {
    const { pool } = setup();
    const alias = { ...primary, accountId: "alias", reasoningEffort: "low" } as const;
    const state = { ...initialSelectionState(pinned), nextSelection: { mode: "pinned", primary: alias, fallback } } as const;

    expect(pickModel(pool, state, "worker", primary.accountId)).toMatchObject({ kind: "ready", slot: "fallback", target: fallback });
    pool.acquireSlot(fallback.accountId);
    expect(pickModel(pool, state, "worker", primary.accountId)).toEqual({ kind: "pause" });
  });

  it("drops a persisted shared-quota backup so a healthy primary still runs, while rejecting new submissions", () => {
    const { pool } = setup();
    const alias = { ...primary, accountId: "alias", reasoningEffort: "low" } as const;
    const invalidPair: ModelSelection = { mode: "pinned", primary, fallback: alias };

    expect(() => pool.validateSelection(invalidPair)).toThrow(expect.objectContaining({ code: "CONFLICT" }));
    const state = initialSelectionState(invalidPair);
    expect(pickModel(pool, state, "lead")).toMatchObject({ kind: "ready", slot: "primary", target: primary });
    expect(pickModel(pool, state, "lead", primary.accountId)).toEqual({ kind: "pause" });
  });
});

describe("activated", () => {
  it("consumes a pending choice once and preserves a newer stored revision", () => {
    const { repo, workspace, pool } = setup();
    const task = repo.createTask({ workspaceId: workspace.id, prompt: "Run", selection: pinned });
    const state = { ...repo.models.readTask(task.id), activeSlot: "primary", nextSelection: auto, revision: 1 } as const;
    expect(repo.models.saveTask(task.id, state, 0)).toBe(true);
    const pick = pickModel(pool, state, "worker");
    if (pick.kind !== "auto") throw new Error("Expected the pending Auto choice");

    const next = activated(state, pick);
    expect(next).toEqual({ selection: auto, activeSlot: null, nextSelection: null, revision: 2 });
    expect(activated(next, pick)).toBe(next);

    const newer = { ...state, nextSelection: pinned, revision: 2 };
    expect(repo.models.saveTask(task.id, newer, state.revision)).toBe(true);
    expect(repo.models.saveTask(task.id, next, state.revision)).toBe(false);
    expect(repo.models.readTask(task.id)).toEqual(newer);
  });
});
