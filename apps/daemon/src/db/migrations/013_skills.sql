-- What the user chose about skills, and which frozen copies each task and run used.
-- workspace_id is '' for a preference that holds in every project.
CREATE TABLE skill_prefs (
  scope TEXT NOT NULL CHECK (scope IN ('project', 'global', 'cli', 'builtin')),
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  PRIMARY KEY (scope, workspace_id, name)
);

CREATE TABLE skill_trust (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (workspace_id, name, hash)
);

CREATE TABLE cli_skill_choices (
  real_path TEXT PRIMARY KEY,
  choice TEXT NOT NULL CHECK (choice IN ('pending', 'moved', 'keep', 'ignore')),
  backup_path TEXT,
  links_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE task_skills (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'global', 'cli', 'builtin')),
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (task_id, position)
);

CREATE TABLE run_skills (
  run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'global', 'cli', 'builtin')),
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, scope, name)
);

CREATE TABLE skill_installs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  chat_session_id TEXT,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'installed', 'dismissed')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
