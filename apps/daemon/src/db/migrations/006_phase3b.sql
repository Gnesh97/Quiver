ALTER TABLE tasks ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN spec_artifact_id TEXT;
ALTER TABLE tasks ADD COLUMN port_base INTEGER;
ALTER TABLE tasks ADD COLUMN merge_queued_at TEXT;

CREATE TABLE artifacts_new (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO artifacts_new
  SELECT a.id, t.workspace_id, a.task_id, a.run_id, a.kind, a.title, a.payload_json, a.created_at
  FROM artifacts a JOIN tasks t ON t.id = a.task_id;
DROP TABLE artifacts;
ALTER TABLE artifacts_new RENAME TO artifacts;
CREATE INDEX idx_artifacts_task ON artifacts(task_id, created_at);
CREATE INDEX idx_artifacts_workspace_kind ON artifacts(workspace_id, kind, created_at);
