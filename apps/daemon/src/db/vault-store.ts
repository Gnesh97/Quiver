import crypto from "node:crypto";
import { VaultEditSchema, type VaultEdit, type VaultSyncMode, type VaultSyncRecord, type VaultSyncStatus } from "@acp/shared";
import type Database from "better-sqlite3";

export interface StoredVaultSync extends VaultSyncRecord {
  vaultRoot: string | null;
  resolvedSubRoot: string | null;
  snapshotPath: string | null;
  cliPid: number | null;
  cliStartedAt: number | null;
}

type VaultSyncRow = Omit<VaultSyncRecord, "edits"> & { editsJson: string };
type StoredVaultSyncRow = VaultSyncRow & Pick<StoredVaultSync, "vaultRoot" | "resolvedSubRoot" | "snapshotPath" | "cliPid" | "cliStartedAt">;
type VaultSyncPatch = Partial<Pick<StoredVaultSync,
  "status" | "summary" | "edits" | "commitSha" | "snapshotPath" | "undoNotice" | "error"
>>;

const MAX_ACTIONABLE_SYNCS = 50;
const columns = `id, workspace_id AS workspaceId, task_id AS taskId, status, mode, vault_subpath AS vaultSubpath,
  summary, edits_json AS editsJson, commit_sha AS commitSha, undo_notice AS undoNotice, error,
  created_at AS createdAt, updated_at AS updatedAt`;
const storedColumns = `${columns}, vault_root AS vaultRoot, resolved_sub_root AS resolvedSubRoot, snapshot_path AS snapshotPath, cli_pid AS cliPid, cli_started_at AS cliStartedAt`;
const patchColumns: Record<keyof VaultSyncPatch, string> = {
  status: "status",
  summary: "summary",
  edits: "edits_json",
  commitSha: "commit_sha",
  snapshotPath: "snapshot_path",
  undoNotice: "undo_notice",
  error: "error"
};

function parseEdits(json: string): VaultEdit[] {
  try {
    const items: unknown = JSON.parse(json);
    if (!Array.isArray(items)) return [];
    return items.flatMap((item: unknown) => {
      const parsed = VaultEditSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

function mapSync({ editsJson, ...row }: VaultSyncRow): VaultSyncRecord {
  return { ...row, edits: parseEdits(editsJson) };
}

function mapStoredSync({ vaultRoot, resolvedSubRoot, snapshotPath, cliPid, cliStartedAt, ...row }: StoredVaultSyncRow): StoredVaultSync {
  return { ...mapSync(row), vaultRoot, resolvedSubRoot, snapshotPath, cliPid, cliStartedAt };
}

export class VaultStore {
  constructor(private readonly db: Database.Database) {}

  createSync(input: {
    workspaceId: string;
    taskId?: string | null;
    mode: VaultSyncMode;
    vaultSubpath: string;
    vaultRoot?: string | null;
    resolvedSubRoot?: string | null;
    status?: VaultSyncStatus;
    summary?: string;
    edits?: VaultEdit[];
  }): StoredVaultSync {
    const now = new Date().toISOString();
    const row = this.db.prepare(
      `INSERT INTO vault_syncs (id, workspace_id, task_id, status, mode, vault_subpath, vault_root, resolved_sub_root, summary, edits_json, created_at, updated_at)
       VALUES (@id, @workspaceId, @taskId, @status, @mode, @vaultSubpath, @vaultRoot, @resolvedSubRoot, @summary, @editsJson, @now, @now)
       RETURNING ${storedColumns}`
    ).get({
      id: `vs_${crypto.randomUUID().slice(0, 8)}`,
      workspaceId: input.workspaceId,
      taskId: input.taskId ?? null,
      status: input.status ?? "running",
      mode: input.mode,
      vaultSubpath: input.vaultSubpath,
      vaultRoot: input.vaultRoot ?? null,
      resolvedSubRoot: input.resolvedSubRoot ?? null,
      summary: input.summary ?? "",
      editsJson: JSON.stringify(input.edits ?? []),
      now
    }) as StoredVaultSyncRow;
    return mapStoredSync(row);
  }

  getSync(id: string): StoredVaultSync | null {
    const row = this.db.prepare(`SELECT ${storedColumns} FROM vault_syncs WHERE id = ?`).get(id) as StoredVaultSyncRow | undefined;
    return row ? mapStoredSync(row) : null;
  }

  listSyncsByWorkspace(workspaceId: string, limit = 20): VaultSyncRecord[] {
    const rows = this.db.prepare(
      `SELECT ${columns} FROM vault_syncs
       WHERE workspace_id = ?
         AND (
           id IN (
             SELECT id FROM vault_syncs
             WHERE workspace_id = ?
               AND (status IN ('running', 'applying', 'undoing', 'pending_review') OR (status = 'applied' AND snapshot_path IS NOT NULL))
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           )
           OR id IN (
             SELECT id FROM vault_syncs WHERE workspace_id = ?
             ORDER BY created_at DESC, rowid DESC LIMIT ?
           )
         )
       ORDER BY created_at DESC, rowid DESC`
    ).all(workspaceId, workspaceId, MAX_ACTIONABLE_SYNCS, workspaceId, limit) as VaultSyncRow[];
    return rows.map(mapSync);
  }

  claimForApply(id: string): StoredVaultSync | null {
    const { changes } = this.db.prepare(
      "UPDATE vault_syncs SET status = 'applying', updated_at = ? WHERE id = ? AND status = 'pending_review'"
    ).run(new Date().toISOString(), id);
    return changes === 1 ? this.getSync(id) : null;
  }

  claimForUndo(id: string): StoredVaultSync | null {
    const { changes } = this.db.prepare(
      "UPDATE vault_syncs SET status = 'undoing', updated_at = ? WHERE id = ? AND status = 'applied' AND snapshot_path IS NOT NULL"
    ).run(new Date().toISOString(), id);
    return changes === 1 ? this.getSync(id) : null;
  }

  claimForDiscard(id: string): StoredVaultSync | null {
    const { changes } = this.db.prepare(
      "UPDATE vault_syncs SET status = 'discarded', updated_at = ? WHERE id = ? AND status = 'pending_review'"
    ).run(new Date().toISOString(), id);
    return changes === 1 ? this.getSync(id) : null;
  }

  setCliProcess(id: string, pid: number | null, startedAt: number | null): void {
    this.db.prepare(
      "UPDATE vault_syncs SET cli_pid = ?, cli_started_at = ?, updated_at = ? WHERE id = ?"
    ).run(pid, startedAt, new Date().toISOString(), id);
  }

  listInterruptedSyncs(): StoredVaultSync[] {
    const rows = this.db.prepare(
      `SELECT ${storedColumns} FROM vault_syncs WHERE status IN ('running', 'applying', 'undoing')`
    ).all() as StoredVaultSyncRow[];
    return rows.map(mapStoredSync);
  }

  hasNonFailedSyncForTask(taskId: string): boolean {
    return this.db.prepare(
      "SELECT 1 FROM vault_syncs WHERE task_id = ? AND status != 'failed' LIMIT 1"
    ).get(taskId) !== undefined;
  }

  updateSync(id: string, patch: VaultSyncPatch): StoredVaultSync | null {
    const sets = ["updated_at = ?"];
    const params: (string | null)[] = [new Date().toISOString()];
    for (const key of Object.keys(patchColumns) as (keyof VaultSyncPatch)[]) {
      const value = patch[key];
      if (value === undefined) continue;
      sets.push(`${patchColumns[key]} = ?`);
      params.push(Array.isArray(value) ? JSON.stringify(value) : value);
    }
    const row = this.db.prepare(
      `UPDATE vault_syncs SET ${sets.join(", ")} WHERE id = ? RETURNING ${storedColumns}`
    ).get(...params, id) as StoredVaultSyncRow | undefined;
    return row ? mapStoredSync(row) : null;
  }
}
