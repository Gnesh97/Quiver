ALTER TABLE workspaces ADD COLUMN vault_subpath TEXT;

CREATE TABLE IF NOT EXISTS vault_syncs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  mode TEXT NOT NULL,
  vault_subpath TEXT NOT NULL,
  vault_root TEXT,
  resolved_sub_root TEXT,
  summary TEXT NOT NULL DEFAULT '',
  edits_json TEXT NOT NULL DEFAULT '[]',
  commit_sha TEXT,
  snapshot_path TEXT,
  cli_pid INTEGER,
  cli_started_at INTEGER,
  undo_notice TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vault_syncs_workspace ON vault_syncs(workspace_id, created_at DESC);
