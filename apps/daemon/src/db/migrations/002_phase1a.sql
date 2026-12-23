CREATE TABLE IF NOT EXISTS provider_state (
  membership_id TEXT PRIMARY KEY,
  adapter TEXT NOT NULL,
  label TEXT NOT NULL,
  priority INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  health_status TEXT NOT NULL DEFAULT 'unknown',
  concurrency_limit INTEGER NOT NULL DEFAULT 1,
  window_count INTEGER NOT NULL DEFAULT 0,
  window_limit INTEGER NOT NULL DEFAULT 50,
  window_started_at TEXT,
  cooldown_until TEXT,
  last_error TEXT,
  last_health_check_at TEXT,
  manual_reset_at TEXT
);

ALTER TABLE tasks ADD COLUMN profile TEXT NOT NULL DEFAULT 'quick_fix';

ALTER TABLE task_runs ADD COLUMN membership_id TEXT;
ALTER TABLE task_runs ADD COLUMN external_session_id TEXT;
ALTER TABLE task_runs ADD COLUMN handoff_from_run_id TEXT;
ALTER TABLE task_runs ADD COLUMN error_class TEXT;
ALTER TABLE task_runs ADD COLUMN summary TEXT;
