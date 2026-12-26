import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { SelectionState } from "@acp/shared";
import { openDatabase } from "./connection.js";
import { runMigrations } from "./migrate.js";
import { DaemonRepository } from "./repository.js";

const primary = { accountId: "one", model: "gpt-6-luna", reasoningEffort: "high" } as const;
const fallback = { accountId: "two", model: "claude-haiku-5-5", reasoningEffort: "low" } as const;
const selection = { mode: "pinned", primary, fallback } as const;
const state: SelectionState = { selection, nextSelection: { mode: "auto" }, activeSlot: "fallback", revision: 1 };
const skill = { scope: "global", name: "review", hash: "a".repeat(64) } as const;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quiver seçim "));
  const file = path.join(root, "data.sqlite");
  let db = openDatabase(file);
  cleanup.push(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const migrations = new URL("./migrations/", import.meta.url);
  for (const name of fs.readdirSync(migrations).sort().filter((f) => Number(f.split("_")[0]) <= 13)) {
    db.exec(fs.readFileSync(new URL(name, migrations), "utf8"));
  }
  db.pragma("user_version = 13");
  const repo = new DaemonRepository(db);
  const ws = repo.createWorkspace({ name: "project", rootPath: root });
  const chat = repo.createChatSession({ workspaceId: ws.id, membershipId: "one", model: primary.model });
  repo.updateChatSession(chat.id, { externalSessionId: "existing" });
  const task = repo.createTask({ workspaceId: ws.id, prompt: "check", chatSessionId: chat.id });
  repo.skills.saveTaskSkills(task.id, [skill]);
  runMigrations(db);
  return { db, repo, task, chat, root, reopen() {
    db.close();
    db = openDatabase(file);
    runMigrations(db);
    return new DaemonRepository(db);
  } };
}

it("upgrades 013 twice without inferring a pin", () => {
  const { db, repo, task, chat } = fixture();
  runMigrations(db);
  expect(db.pragma("user_version", { simple: true })).toBe(14);
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(repo.models.readTask(task.id).selection).toEqual({ mode: "auto" });
  expect(repo.models.readChat(chat.id).lead.selection).toEqual({ mode: "auto" });
  expect(repo.getChatSession(chat.id)).toMatchObject({ membershipId: "one", externalSessionId: "existing" });
  expect(repo.skills.listTaskSkills(task.id)).toEqual([skill]);
});

it("restores choices, pending turns and muted windows after reopen", () => {
  const { repo, task, chat, reopen } = fixture();
  const pending = { pauseId: "p", messageId: "m", reportTaskId: null, dispatchedTaskIds: [task.id], skills: [skill] };
  const continuation = { pauseId: "p", runId: null, checkpointId: null, commentId: null, instructions: ["continue"] };
  const notice = { accountId: "one", window: "local", endsAt: "2026-12-26T05:00:00.000Z",
    firstObservedAt: "2026-12-26T01:00:00.000Z", dismissedAt: "2026-12-26T02:00:00.000Z", revision: 1 } as const;
  expect(repo.models.saveTask(task.id, state, 0)).toBe(true);
  expect(repo.models.saveTask(task.id, state, 0)).toBe(false);
  expect(repo.models.saveChat(chat.id, state, selection, 0)).toBe(true);
  expect(repo.models.saveChat(chat.id, state, { mode: "auto" }, 0)).toBe(false);
  repo.models.setPendingTurn(chat.id, pending);
  repo.models.setContinuation(task.id, continuation);
  repo.models.saveNotice(notice);
  const run = repo.createTaskRun({ taskId: task.id, pid: null, logPath: "log", provider: "claude-code", selection });
  const next = reopen();
  expect(next.models.readTask(task.id)).toEqual(state);
  expect(next.models.readChat(chat.id)).toEqual({ lead: state, worker: selection });
  expect(next.getTask(task.id)?.selectionState).toEqual(state);
  expect(next.getChatSession(chat.id)?.leadState).toEqual(state);
  expect(next.getTaskRun(run.id)?.selection).toEqual(selection);
  expect(next.models.pendingTurn(chat.id)).toEqual(pending);
  expect(next.models.continuation(task.id)).toEqual(continuation);
  expect(next.models.listNotices()).toEqual([notice]);
});

it("does not interpret corrupt state as Auto or allow duplicate open quota cards", () => {
  const { db, repo, task } = fixture();
  const create = () => repo.createInboxItem({ taskId: task.id, runId: null, kind: "quota_reached", title: "Choose", detail: "", payload: {} });
  const item = create();
  expect(create).toThrow(/UNIQUE/);
  repo.resolveInboxItem(item.id, "approved");
  expect(create()).toBeDefined();
  db.prepare("UPDATE tasks SET selection_state_json = '{}' WHERE id = ?").run(task.id);
  expect(() => repo.models.readTask(task.id)).toThrow();
});

it("round trips a 013 project through catalog, storage and CLI arguments", async () => {
  const { execFileSync } = await import("node:child_process");
  const { getAdapter } = await import("@acp/adapters");
  const { buildModelCatalog } = await import("@acp/core");
  const { selectionSchema } = await import("@acp/shared");
  const { root, repo, task, reopen } = fixture();
  const schema = selectionSchema(buildModelCatalog([
    { id: "one", enabled: true, adapter: "codex-cli" }, { id: "two", enabled: true, adapter: "claude-code" }
  ]));
  const file = path.join(root, "fake-cli.cjs");
  fs.writeFileSync(file, 'require("node:fs").appendFileSync("calls", JSON.stringify(process.argv.slice(2)) + "\\n")');
  const launch = (input: unknown) => {
    const pick = schema.parse(input);
    if (pick.mode !== "pinned") throw new Error("Expected pinned model");
    const { args } = getAdapter("codex-cli").buildCommand({
      cwd: root, prompt: "check", model: pick.primary.model, effort: pick.primary.reasoningEffort
    });
    execFileSync(process.execPath, [file, ...args], { cwd: root });
  };
  expect(() => launch({ ...selection, primary: { ...primary, reasoningEffort: "max" } })).toThrow();
  expect(fs.existsSync(path.join(root, "calls"))).toBe(false);
  repo.models.saveTask(task.id, { ...state, activeSlot: "primary", nextSelection: null, selection: schema.parse(selection) }, 0);
  const stored = reopen().models.readTask(task.id);
  expect(stored.selection).toEqual(selection);
  launch(stored.selection);
  const args = JSON.parse(fs.readFileSync(path.join(root, "calls"), "utf8")) as string[];
  expect(args.slice(args.indexOf("-m"), args.indexOf("-m") + 4)).toEqual(["-m", primary.model, "-c", 'model_reasoning_effort="high"']);
});

it("restores a full-size note even when masking makes it longer", () => {
  const { repo, task, reopen } = fixture();
  const prefix = "x".repeat(3992);
  repo.models.setContinuation(task.id, {
    pauseId: "p", runId: null, commentId: null, checkpointId: null, instructions: [prefix + " token=a"]
  });
  expect(reopen().models.continuation(task.id)?.instructions).toEqual([prefix + " token=[REDACTED_SECRET]"]);
});
