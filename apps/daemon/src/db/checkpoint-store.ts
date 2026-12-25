import crypto from "node:crypto";
import type Database from "better-sqlite3";

export interface Checkpoint {
  id: string;
  taskId: string;
  runId: string | null;
  parentId: string | null;
  commitSha: string;
  treeSha: string;
  eventId: number | null;
  logOffset: number | null;
  label: string;
  createdAt: string;
}

const columns = `id, task_id AS taskId, run_id AS runId, parent_id AS parentId, commit_sha AS commitSha,
  tree_sha AS treeSha, event_id AS eventId, log_offset AS logOffset, label, created_at AS createdAt`;

export class CheckpointStore {
  constructor(private readonly db: Database.Database) {}

  /** `id` can be given, because the name of the git ref is needed before the record exists. */
  insert(input: Omit<Checkpoint, "id" | "createdAt"> & { id?: string }): Checkpoint {
    const checkpoint: Checkpoint = {
      ...input,
      id: input.id ?? `ckp_${crypto.randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString()
    };
    this.db
      .prepare(
        `INSERT INTO checkpoints
           (id, task_id, run_id, parent_id, commit_sha, tree_sha, event_id, log_offset, label, created_at)
         VALUES
           (@id, @taskId, @runId, @parentId, @commitSha, @treeSha, @eventId, @logOffset, @label, @createdAt)`
      )
      .run(checkpoint);
    return checkpoint;
  }

  getById(id: string): Checkpoint | null {
    const row = this.db.prepare(`SELECT ${columns} FROM checkpoints WHERE id = ?`).get(id);
    return (row as Checkpoint | undefined) ?? null;
  }

  getLatestByTask(taskId: string): Checkpoint | null {
    const row = this.db
      .prepare(`SELECT ${columns} FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(taskId);
    return (row as Checkpoint | undefined) ?? null;
  }

  /** Oldest first. Ids are random, so rowid breaks same-millisecond ties in insertion order. */
  listByTask(taskId: string): Checkpoint[] {
    return this.db
      .prepare(`SELECT ${columns} FROM checkpoints WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as Checkpoint[];
  }

  countByTask(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE task_id = ?").get(taskId);
    return (row as { n: number }).n;
  }

  /** Returns the deleted records, oldest first; the caller deletes their git refs. */
  deleteOldestBeyond(taskId: string, maxCount = 50): Checkpoint[] {
    return this.db.transaction(() => {
      const all = this.listByTask(taskId);
      const excess = all.slice(0, Math.max(0, all.length - maxCount));
      const remove = this.db.prepare("DELETE FROM checkpoints WHERE id = ?");
      for (const { id } of excess) remove.run(id);
      return excess;
    })();
  }
}
