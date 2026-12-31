import { quotaUnits, type RunFact } from "@acp/core";
import { NO_VERDICT_FINDING } from "@acp/shared";
import type { ChatUsageReport, EffortLevel, EvidenceBundlePayload, ModelTier, QuotaWindow, TokenUsage } from "@acp/shared";
import type Database from "better-sqlite3";

export interface RepeatedFailure {
  signature: string;
  title: string;
  sample: string;
  taskCount: number;
}

const runTokenTotals = `
  COALESCE(SUM(u.input_tokens), 0) AS inputTokens,
  COALESCE(SUM(u.cached_input_tokens), 0) AS cachedInputTokens,
  COALESCE(SUM(u.output_tokens), 0) AS outputTokens`;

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

  sessionUsage(adapterId: string, externalSessionId: string, total: TokenUsage, resumed: boolean): TokenUsage | null {
    return this.db.transaction(() => {
      const previous = this.db.prepare(
        `SELECT input_tokens AS inputTokens, cached_input_tokens AS cachedInputTokens, output_tokens AS outputTokens
         FROM usage_baselines WHERE adapter = ? AND external_session_id = ?`
      ).get(adapterId, externalSessionId) as TokenUsage | undefined;

      this.db.prepare(
        `INSERT INTO usage_baselines (adapter, external_session_id, input_tokens, cached_input_tokens, output_tokens)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(adapter, external_session_id) DO UPDATE SET
           input_tokens = excluded.input_tokens,
           cached_input_tokens = excluded.cached_input_tokens,
           output_tokens = excluded.output_tokens`
      ).run(adapterId, externalSessionId, total.inputTokens, total.cachedInputTokens, total.outputTokens);

      if (!previous) return resumed ? null : total;
      const delta = {
        inputTokens: total.inputTokens - previous.inputTokens,
        cachedInputTokens: total.cachedInputTokens - previous.cachedInputTokens,
        outputTokens: total.outputTokens - previous.outputTokens
      };
      if (delta.inputTokens < 0 || delta.cachedInputTokens < 0 || delta.outputTokens < 0) return total;
      return delta;
    })();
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

  /**
   * The first run of every task started since then. Tasks whose outcome says nothing about the model are left out:
   * still in work, stopped by the user, never started, or ended by a limit, a sign-in or a passing fault.
   */
  listRunFacts(sinceIso: string): RunFact[] {
    const rows = this.db
      .prepare(
        `SELECT r.id AS runId, r.task_id AS taskId, r.provider AS adapter, r.status, u.score, u.tier, u.effort,
           COALESCE(u.input_tokens, 0) AS inputTokens, COALESCE(u.cached_input_tokens, 0) AS cachedInputTokens,
           COALESCE(u.output_tokens, 0) AS outputTokens,
           -- A run that only resolves a merge conflict corrects nothing the model did.
           (SELECT COUNT(*) FROM task_runs x WHERE x.task_id = r.task_id) - 1
             - (SELECT COUNT(*) FROM inbox_items i WHERE i.task_id = r.task_id AND i.kind = 'merge_conflict' AND i.status = 'approved'
               -- Only a git conflict: the same kind of item also reports checks that failed while merging.
               AND json_extract(i.payload_json, '$.conflict') = 1)
             AS fixRuns,
           EXISTS (SELECT 1 FROM diff_comments c WHERE c.task_id = r.task_id) AS commented,
           (SELECT payload_json FROM artifacts a WHERE a.task_id = r.task_id AND a.run_id = r.id AND a.kind = 'evidence_bundle' ORDER BY a.rowid LIMIT 1) AS evidence
         FROM task_runs r JOIN run_usage u ON u.run_id = r.id
         WHERE r.started_at >= ? AND u.score IS NOT NULL
           AND json_extract(r.selection_json, '$.mode') IS NOT 'pinned'
           AND r.rowid = (SELECT MIN(x.rowid) FROM task_runs x WHERE x.task_id = r.task_id)
           AND NOT EXISTS (SELECT 1 FROM task_runs x WHERE x.task_id = r.task_id AND x.error_class IN ('rate_limit', 'auth', 'transient'))
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = r.task_id AND e.type = 'run.stopped'
             AND json_extract(e.payload_json, '$.by') = 'user')
           AND NOT EXISTS (SELECT 1 FROM events e WHERE e.task_id = r.task_id AND e.run_id = r.id AND e.type = 'run.started'
             AND json_extract(e.payload_json, '$.skipVerification') = 1)
           AND r.status NOT IN ('running', 'reconciled')
           AND NOT (r.status = 'failed' AND r.exit_code IS NULL)`
      )
      .all(sinceIso) as Array<TokenUsage & {
        runId: string; taskId: string; adapter: string; status: string; score: number; tier: ModelTier; effort: EffortLevel;
        fixRuns: number; commented: number; evidence: string | null;
      }>;
    return rows.flatMap((row) => {
      // Completed but never checked: not judged yet.
      if (row.status === "completed" && !row.evidence) return [];
      const evidence = row.evidence ? (JSON.parse(row.evidence) as EvidenceBundlePayload) : null;
      // An audit no reviewer gave (nobody free, it did not run, or it said nothing usable) is no verdict on the work.
      const audit = evidence?.audit?.reviewerMembershipId && !evidence.audit.summary.startsWith("Audit unavailable")
        && !evidence.audit.findings.some((finding) => finding.summary === NO_VERDICT_FINDING)
        ? evidence.audit : null;
      if (evidence && !evidence.checks.length && !audit) return [];
      const verified = Boolean(evidence && evidence.checks.every((check) => check.ok)
        && !audit?.findings.some((finding) => finding.severity === "high"));
      return [{
        taskId: row.taskId, adapter: row.adapter, score: row.score, tier: row.tier, effort: row.effort,
        units: quotaUnits(row),
        passedFirstTime: row.status === "completed" && verified && row.fixRuns <= 0 && !row.commented
      }];
    });
  }

  addChatUsage(chatSessionId: string, usage: TokenUsage | null): void {
    this.db.prepare(
      `INSERT INTO chat_usage (chat_session_id, turns, reported_turns, input_tokens, cached_input_tokens, output_tokens)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(chat_session_id) DO UPDATE SET
         turns = turns + 1,
         reported_turns = reported_turns + excluded.reported_turns,
         input_tokens = input_tokens + excluded.input_tokens,
         cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens,
         output_tokens = output_tokens + excluded.output_tokens`
    ).run(chatSessionId, usage ? 1 : 0, usage?.inputTokens ?? 0, usage?.cachedInputTokens ?? 0, usage?.outputTokens ?? 0);
  }

  chatUsage(chatSessionId: string): ChatUsageReport {
    const row = this.db.prepare(
      `SELECT turns, reported_turns AS reportedTurns, input_tokens AS inputTokens,
         cached_input_tokens AS cachedInputTokens, output_tokens AS outputTokens
       FROM chat_usage WHERE chat_session_id = ?`
    ).get(chatSessionId) as (TokenUsage & { turns: number; reportedTurns: number }) | undefined;
    const tasks = this.db.prepare(
      `SELECT t.id AS taskId, t.prompt, COUNT(r.id) AS runs,
         COUNT(CASE WHEN u.input_tokens IS NOT NULL AND u.cached_input_tokens IS NOT NULL
                    AND u.output_tokens IS NOT NULL THEN 1 END) AS reportedRuns,
         ${runTokenTotals}
       FROM tasks t LEFT JOIN task_runs r ON r.task_id = t.id
       LEFT JOIN run_usage u ON u.run_id = r.id
       WHERE t.chat_session_id = ? GROUP BY t.id ORDER BY t.created_at, t.rowid`
    ).all(chatSessionId) as Array<TokenUsage & { taskId: string; prompt: string; runs: number; reportedRuns: number }>;
    return {
      lead: row ? {
        turns: row.turns, reportedTurns: row.reportedTurns,
        usage: { inputTokens: row.inputTokens, cachedInputTokens: row.cachedInputTokens, outputTokens: row.outputTokens }
      } : null,
      tasks: tasks.map(({ taskId, prompt, runs, reportedRuns, ...usage }) => ({
        taskId, title: Array.from(prompt.split(/[\r\n]/, 1)[0] ?? "").slice(0, 80).join(""), runs, reportedRuns, usage
      }))
    };
  }

  /** What each account ran since then. */
  listUsageTotals(sinceIso: string): { membershipId: string; runs: number; units: number; usage: TokenUsage }[] {
    const rows = this.db
      .prepare(
        `SELECT r.membership_id AS membershipId, COUNT(*) AS runs, ${runTokenTotals}
         FROM task_runs r LEFT JOIN run_usage u ON u.run_id = r.id
         WHERE r.started_at >= ? AND r.membership_id IS NOT NULL GROUP BY r.membership_id ORDER BY r.membership_id`
      )
      .all(sinceIso) as Array<TokenUsage & { membershipId: string; runs: number }>;
    return rows.map(({ membershipId, runs, ...usage }) => ({ membershipId, runs, units: quotaUnits(usage), usage }));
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
