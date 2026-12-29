ALTER TABLE tasks ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto_edit'
  CHECK (permission_mode IN ('ask', 'auto_edit', 'full_auto'));
