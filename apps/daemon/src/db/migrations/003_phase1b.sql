ALTER TABLE workspaces ADD COLUMN acp_config_json TEXT;
ALTER TABLE workspaces ADD COLUMN allow_bootstrap_commands INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS diff_comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  code_snippet TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  triggered_run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_diff_comments_task ON diff_comments(task_id, created_at);
