import type Database from "better-sqlite3";
import { scrubSecretsAndPii } from "@acp/core";
import {
  initialSelectionState, ModelSelectionSchema, PendingTurnSchema, QuotaNoticeSchema, SelectionStateSchema,
  TaskContinuationSchema, type ModelSelection, type PendingTurn, type QuotaNotice, type SelectionState, type TaskContinuation
} from "@acp/shared";

export function readState(json: string | null): SelectionState {
  return json === null ? initialSelectionState() : SelectionStateSchema.parse(JSON.parse(json));
}

export function readChoice(json: string | null): ModelSelection {
  return json === null ? { mode: "auto" } : ModelSelectionSchema.parse(JSON.parse(json));
}

function serializeNext(state: SelectionState, expected: number): string {
  if (state.revision !== expected + 1) throw new RangeError("Expected the next selection revision");
  return JSON.stringify(SelectionStateSchema.parse(state));
}

export class ModelStore {
  constructor(private readonly db: Database.Database) {}

  readTask(taskId: string): SelectionState {
    const row = this.db.prepare("SELECT selection_state_json FROM tasks WHERE id = ?").get(taskId) as
      { selection_state_json: string | null } | undefined;
    if (!row) throw new Error("Task not found");
    return readState(row.selection_state_json);
  }

  readChat(chatId: string): { lead: SelectionState; worker: ModelSelection } {
    const row = this.db.prepare("SELECT lead_state_json, worker_selection_json FROM chat_sessions WHERE id = ?").get(chatId) as
      { lead_state_json: string | null; worker_selection_json: string | null } | undefined;
    if (!row) throw new Error("Chat not found");
    return { lead: readState(row.lead_state_json), worker: readChoice(row.worker_selection_json) };
  }

  // The revision belongs to both chat choices. An older finishing turn cannot overwrite either.
  saveChat(chatId: string, lead: SelectionState, worker: ModelSelection, expectedRevision: number): boolean {
    return this.db.prepare(`UPDATE chat_sessions SET lead_state_json = ?, worker_selection_json = ?, updated_at = ?
      WHERE id = ? AND CASE WHEN lead_state_json IS NULL THEN 0 ELSE json_extract(lead_state_json, '$.revision') END = ?`)
      .run(serializeNext(lead, expectedRevision), JSON.stringify(ModelSelectionSchema.parse(worker)),
        new Date().toISOString(), chatId, expectedRevision).changes === 1;
  }

  saveTask(taskId: string, state: SelectionState, expectedRevision: number): boolean {
    return this.db.prepare(`UPDATE tasks SET selection_state_json = ?, updated_at = ?
      WHERE id = ? AND CASE WHEN selection_state_json IS NULL THEN 0 ELSE json_extract(selection_state_json, '$.revision') END = ?`)
      .run(serializeNext(state, expectedRevision), new Date().toISOString(), taskId, expectedRevision).changes === 1;
  }

  setPendingTurn(chatId: string, turn: PendingTurn | null): void {
    this.db.prepare("UPDATE chat_sessions SET pending_turn_json = ? WHERE id = ?")
      .run(turn === null ? null : JSON.stringify(PendingTurnSchema.parse(turn)), chatId);
  }

  pendingTurn(chatId: string): PendingTurn | null {
    const json = this.db.prepare("SELECT pending_turn_json FROM chat_sessions WHERE id = ?").pluck().get(chatId);
    return typeof json === "string" ? PendingTurnSchema.parse(JSON.parse(json)) : null;
  }

  setContinuation(taskId: string, value: TaskContinuation | null): void {
    const data = value && TaskContinuationSchema.parse(value);
    if (data) data.instructions = data.instructions.map((line) => scrubSecretsAndPii(line).text);
    this.db.prepare("UPDATE tasks SET continuation_json = ? WHERE id = ?").run(data && JSON.stringify(data), taskId);
  }

  continuation(taskId: string): TaskContinuation | null {
    const json = this.db.prepare("SELECT continuation_json FROM tasks WHERE id = ?").pluck().get(taskId);
    return typeof json === "string" ? TaskContinuationSchema.parse(JSON.parse(json)) : null;
  }

  saveNotice(notice: QuotaNotice): void {
    this.db.prepare(`INSERT INTO quota_notices (account_id, window, ends_at, first_observed_at, dismissed_at, revision)
      VALUES (@accountId, @window, @endsAt, @firstObservedAt, @dismissedAt, @revision)
      ON CONFLICT(account_id, window, ends_at) DO UPDATE SET
        dismissed_at = COALESCE(quota_notices.dismissed_at, excluded.dismissed_at), revision = excluded.revision
      WHERE excluded.revision > quota_notices.revision`).run(QuotaNoticeSchema.parse(notice));
  }

  listNotices(): QuotaNotice[] {
    return this.db.prepare(`SELECT account_id AS accountId, window, ends_at AS endsAt, first_observed_at AS firstObservedAt,
      dismissed_at AS dismissedAt, revision FROM quota_notices ORDER BY ends_at, account_id, window`)
      .all().map((row) => QuotaNoticeSchema.parse(row));
  }
}
