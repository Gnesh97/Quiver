-- NULL on older rows means Auto. The last CLI used by a chat is not a preference.
ALTER TABLE chat_sessions ADD COLUMN lead_state_json TEXT;
ALTER TABLE chat_sessions ADD COLUMN worker_selection_json TEXT;
ALTER TABLE chat_sessions ADD COLUMN pending_turn_json TEXT;
ALTER TABLE tasks ADD COLUMN selection_state_json TEXT;
ALTER TABLE tasks ADD COLUMN continuation_json TEXT;
ALTER TABLE tasks ADD COLUMN dispatch_turn_id TEXT;
ALTER TABLE tasks ADD COLUMN dispatch_key TEXT;
ALTER TABLE task_runs ADD COLUMN selection_json TEXT;

CREATE UNIQUE INDEX idx_tasks_dispatch ON tasks(chat_session_id, dispatch_turn_id, dispatch_key)
  WHERE dispatch_turn_id IS NOT NULL AND dispatch_key IS NOT NULL;
CREATE UNIQUE INDEX idx_pending_quota ON inbox_items(task_id)
  WHERE kind = 'quota_reached' AND status = 'pending';

CREATE TABLE quota_notices (
  account_id TEXT NOT NULL,
  window TEXT NOT NULL CHECK (window IN ('local', 'five_hour', 'weekly')),
  ends_at TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  dismissed_at TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  PRIMARY KEY (account_id, window, ends_at)
);
