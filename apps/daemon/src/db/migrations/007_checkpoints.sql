CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
  parent_id TEXT REFERENCES checkpoints(id) ON DELETE SET NULL,
  commit_sha TEXT NOT NULL,
  tree_sha TEXT NOT NULL,
  event_id INTEGER,
  log_offset INTEGER,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_checkpoints_task ON checkpoints(task_id, created_at);

ALTER TABLE tasks ADD COLUMN parent_checkpoint_id TEXT;
