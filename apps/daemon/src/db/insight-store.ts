import type { EffortLevel, ModelTier, QuotaWindow, TokenUsage } from "@acp/shared";
import type Database from "better-sqlite3";

export interface RepeatedFailure {
  signature: string;
  title: string;
  sample: string;
  taskCount: number;
}

/** Account limits, per-run facts and repeated failures. */
export class InsightStore {
  constructor(private readonly db: Database.Database) {}

  /** A report older than the stored one is dropped. */
  saveQuota(membershipId: string, w: QuotaWindow): void {
    this.db
      .prepare(
        `INSERT INTO quota_snapshots (membership_id, window, used_ratio, resets_at, status, observed_at)
         VALUES (@membershipId, @window, @usedRatio, @resetsAt, @status, @observedAt)
         ON CONFLICT(membership_id, window) DO UPDATE SET
           used_ratio = excluded.used_ratio, resets_at = excluded.resets_at,
           status = excluded.status, observed_at = excluded.observed_at
         WHERE excluded.observed_at >= observed_at`
      )
      .run({ membershipId, ...w });
  }

  listQuota(membershipId: string): QuotaWindow[] {
    return this.db
      .prepare(
        `SELECT window, used_ratio AS usedRatio, resets_at AS resetsAt, status, observed_at AS observedAt
         FROM quota_snapshots WHERE membership_id = ? ORDER BY window`
      )
      .all(membershipId) as QuotaWindow[];
  }

  clearQuota(membershipId: string): void {
    this.db.prepare("DELETE FROM quota_snapshots WHERE membership_id = ?").run(membershipId);
  }

  saveRunRouting(runId: string, routing: { score: number; tier: ModelTier; effort: EffortLevel }): void {
    this.db
      .prepare(
        `INSERT INTO run_usage (run_id, score, tier, effort) VALUES (@runId, @score, @tier, @effort)
         ON CONFLICT(run_id) DO UPDATE SET score = excluded.score, tier = excluded.tier, effort = excluded.effort`
      )
      .run({ runId, score: routing.score, tier: routing.tier, effort: routing.effort });
  }

  runRouting(runId: string): { score: number; tier: ModelTier; effort: EffortLevel } | null {
    const row = this.db.prepare("SELECT score, tier, effort FROM run_usage WHERE run_id = ? AND score IS NOT NULL").get(runId);
    return (row as { score: number; tier: ModelTier; effort: EffortLevel } | undefined) ?? null;
  }

  addRunUsage(runId: string, usage: TokenUsage): void {
    this.db
      .prepare(
        `INSERT INTO run_usage (run_id, input_tokens, cached_input_tokens, output_tokens)
         VALUES (@runId, @inputTokens, @cachedInputTokens, @outputTokens)
         ON CONFLICT(run_id) DO UPDATE SET
           input_tokens = COALESCE(input_tokens, 0) + excluded.input_tokens,
           cached_input_tokens = COALESCE(cached_input_tokens, 0) + excluded.cached_input_tokens,
           output_tokens = COALESCE(output_tokens, 0) + excluded.output_tokens`
      )
      .run({ runId, ...usage });
  }

  addFailure(input: { workspaceId: string; taskId: string; signature: string; title: string; sample: string }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO failure_signatures (workspace_id, task_id, signature, title, sample, created_at)
         VALUES (@workspaceId, @taskId, @signature, @title, @sample, @createdAt)`
      )
      .run({ ...input, createdAt: new Date().toISOString() });
  }

  /** Failures seen in at least `minTasks` tasks that nobody has saved or dismissed yet. */
  listRepeated(workspaceId: string, minTasks: number): RepeatedFailure[] {
    // With a single MAX(), SQLite takes the bare columns from that row: the newest wording wins.
    return this.db
      .prepare(
        `SELECT signature, title, sample, taskCount FROM (
           SELECT signature, title, sample, COUNT(*) AS taskCount, MAX(rowid) AS latest
           FROM failure_signatures f
           WHERE workspace_id = ? AND NOT EXISTS (
             SELECT 1 FROM playbooks p WHERE p.workspace_id = f.workspace_id AND p.signature = f.signature
           )
           GROUP BY signature HAVING COUNT(*) >= ?
         ) ORDER BY latest DESC`
      )
      .all(workspaceId, minTasks) as RepeatedFailure[];
  }

  setPlaybook(workspaceId: string, signature: string, status: "saved" | "dismissed", target: string | null): void {
    this.db
      .prepare(
        `INSERT INTO playbooks (workspace_id, signature, status, target, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, signature) DO UPDATE SET status = excluded.status, target = excluded.target`
      )
      .run(workspaceId, signature, status, target, new Date().toISOString());
  }
}
