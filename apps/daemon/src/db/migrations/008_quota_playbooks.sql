CREATE TABLE quota_snapshots (
  membership_id TEXT NOT NULL,
  window TEXT NOT NULL,
  used_ratio REAL,
  resets_at TEXT,
  status TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (membership_id, window)
);

-- Usage and routing arrive separately and in either order, so every fact is nullable.
CREATE TABLE run_usage (
  run_id TEXT PRIMARY KEY REFERENCES task_runs(id) ON DELETE CASCADE,
  score INTEGER,
  tier TEXT,
  effort TEXT,
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER
);

CREATE TABLE failure_signatures (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  signature TEXT NOT NULL,
  title TEXT NOT NULL,
  sample TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, signature)
);
CREATE INDEX idx_failure_signatures_workspace ON failure_signatures(workspace_id, signature);

CREATE TABLE playbooks (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  signature TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('saved', 'dismissed')),
  target TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, signature)
);
