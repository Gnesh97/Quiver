import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { scrubSecretsAndPii } from "@acp/core";
import {
  CheckpointSchema, CreateTaskInputSchema, initialSelectionState, IssueSelectionSchema, ModelSelectionSchema,
  PendingTurnSchema, PermissionModeSchema, QuotaNoticeSchema, RoutingOverrideSchema, SelectionStateSchema, TaskContinuationSchema,
  TaskProfileIdSchema, type ModelSelection, type PendingTurn, type PermissionMode, type QuotaNotice, type QuotaNoticeView, type RoutingOverride,
  type SelectionState, type TaskContinuation, type TaskProfileId
} from "@acp/shared";

/** Persistable options for reconstructing a queued launch. */
export interface QueuedStart {
  profile?: TaskProfileId;
  permissionMode?: PermissionMode;
  membershipId?: string;
  provider?: string;
  override?: RoutingOverride;
  skipVerification?: boolean;
  issueNumber?: number;
  fromCheckpoint?: { id: string; commitSha: string };
}

export interface StoredNotice extends QuotaNotice {
  id: string;
  resetReported: boolean;
  status: QuotaNoticeView["status"];
}

export function readState(json: string | null): SelectionState {
  return json === null ? initialSelectionState() : SelectionStateSchema.parse(JSON.parse(json));
}

export function readChoice(json: string | null): ModelSelection {
  return json === null ? { mode: "auto" } : ModelSelectionSchema.parse(JSON.parse(json));
}

export function readPendingTurn(json: string): PendingTurn {
  return PendingTurnSchema.parse(JSON.parse(json));
}

const queuedCheckpointSchema = CheckpointSchema.pick({ id: true, commitSha: true }).strict().optional();
const queuedOverrideSchema = RoutingOverrideSchema.strict().optional();
const queuedProfileSchema = TaskProfileIdSchema.optional();
const queuedPermissionModeSchema = PermissionModeSchema.optional();
const queuedIssueNumberSchema = IssueSelectionSchema.shape.number.optional();
const taskInputFields = CreateTaskInputSchema.shape;

function parseQueuedStart(value: unknown): QueuedStart {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Expected queued launch options");
  const { profile, permissionMode, membershipId, provider, override, skipVerification, issueNumber, fromCheckpoint, ...unused } = value as Record<string, unknown>;
  if (Object.keys(unused).length) throw new TypeError("Unexpected queued launch fields");
  return {
    profile: queuedProfileSchema.parse(profile),
    permissionMode: queuedPermissionModeSchema.parse(permissionMode),
    membershipId: taskInputFields.membershipId.parse(membershipId),
    provider: taskInputFields.provider.parse(provider),
    override: queuedOverrideSchema.parse(override),
    skipVerification: taskInputFields.skipVerification.parse(skipVerification),
    issueNumber: queuedIssueNumberSchema.parse(issueNumber),
    fromCheckpoint: queuedCheckpointSchema.parse(fromCheckpoint)
  };
}

export function serializeQueuedStart(options: QueuedStart): string {
  const { profile, permissionMode, membershipId, provider, override, skipVerification, issueNumber, fromCheckpoint } = options;
  return JSON.stringify(parseQueuedStart({ profile, permissionMode, membershipId, provider, override, skipVerification, issueNumber, fromCheckpoint }));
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
    return typeof json === "string" ? readPendingTurn(json) : null;
  }

  findDispatch(chatId: string, turnId: string, key: string): string | null {
    const id = this.db.prepare("SELECT id FROM tasks WHERE chat_session_id = ? AND dispatch_turn_id = ? AND dispatch_key = ?")
      .pluck().get(chatId, turnId, key) as string | undefined;
    return id ?? null;
  }

  dispatchedTaskIds(chatId: string, turnId: string): string[] {
    return this.db.prepare(`SELECT id FROM tasks
      WHERE chat_session_id = ? AND dispatch_turn_id = ? AND dispatch_key IS NOT NULL ORDER BY rowid`)
      .pluck().all(chatId, turnId) as string[];
  }

  setQueuedStart(taskId: string, options: QueuedStart | null): void {
    this.db.prepare("UPDATE tasks SET queued_start_json = ? WHERE id = ?")
      .run(options === null ? null : serializeQueuedStart(options), taskId);
  }

  queuedStart(taskId: string): QueuedStart | null {
    const json = this.db.prepare("SELECT queued_start_json FROM tasks WHERE id = ?").pluck().get(taskId);
    if (typeof json !== "string") return null;
    try {
      return parseQueuedStart(JSON.parse(json));
    } catch {
      return null;
    }
  }

  setContinuation(taskId: string, value: TaskContinuation | null): void {
    const data = value && TaskContinuationSchema.parse({
      ...value, instructions: value.instructions.map((line) => scrubSecretsAndPii(line).text)
    });
    this.db.prepare("UPDATE tasks SET continuation_json = ? WHERE id = ?").run(data && JSON.stringify(data), taskId);
  }

  continuation(taskId: string): TaskContinuation | null {
    const json = this.db.prepare("SELECT continuation_json FROM tasks WHERE id = ?").pluck().get(taskId);
    return typeof json === "string" ? TaskContinuationSchema.parse(JSON.parse(json)) : null;
  }

  saveNotice(notice: QuotaNotice): void {
    this.db.prepare(`INSERT INTO quota_notices (id, account_id, window, ends_at, first_observed_at, dismissed_at, revision)
      VALUES (@id, @accountId, @window, @endsAt, @firstObservedAt, @dismissedAt, @revision)
      ON CONFLICT(account_id, window, ends_at) DO UPDATE SET
        dismissed_at = COALESCE(quota_notices.dismissed_at, excluded.dismissed_at), revision = excluded.revision
      WHERE excluded.revision > quota_notices.revision`).run({ ...QuotaNoticeSchema.parse(notice), id: `qn_${randomUUID()}` });
  }

  listNotices(): QuotaNotice[] {
    return this.db.prepare(`SELECT account_id AS accountId, window, ends_at AS endsAt, first_observed_at AS firstObservedAt,
      dismissed_at AS dismissedAt, revision FROM quota_notices ORDER BY ends_at, account_id, window`)
      .all().map((row) => QuotaNoticeSchema.parse(row));
  }

  noticeRecords(accountId: string): StoredNotice[] {
    const rows = this.db.prepare(`SELECT id, account_id AS accountId, window, ends_at AS endsAt,
      first_observed_at AS firstObservedAt, dismissed_at AS dismissedAt, revision,
      reset_reported AS resetReported, view_status AS status
      FROM quota_notices WHERE account_id = ? ORDER BY ends_at DESC`).all(accountId) as
      (Omit<StoredNotice, "resetReported"> & { resetReported: number })[];
    return rows.map(({ id, resetReported, status, ...notice }) =>
      ({ ...QuotaNoticeSchema.parse(notice), id, resetReported: resetReported === 1, status }));
  }

  saveNoticeRecord({ id, resetReported, status, ...notice }: StoredNotice): void {
    this.db.prepare(`INSERT INTO quota_notices (
        id, account_id, window, ends_at, first_observed_at, dismissed_at, revision, reset_reported, view_status)
      VALUES (@id, @accountId, @window, @endsAt, @firstObservedAt, @dismissedAt, @revision, @resetReported, @status)
      ON CONFLICT(id) DO UPDATE SET ends_at = excluded.ends_at, dismissed_at = excluded.dismissed_at,
        revision = excluded.revision, reset_reported = excluded.reset_reported, view_status = excluded.view_status
      WHERE excluded.revision > quota_notices.revision`)
      .run({ ...QuotaNoticeSchema.parse(notice), id, resetReported: Number(resetReported), status });
  }

  deleteNotice(id: string): void {
    this.db.prepare("DELETE FROM quota_notices WHERE id = ?").run(id);
  }
}
