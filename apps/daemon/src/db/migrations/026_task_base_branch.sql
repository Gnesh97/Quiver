ALTER TABLE tasks ADD COLUMN base_branch TEXT;

UPDATE tasks
SET base_branch = (SELECT main_branch FROM workspaces WHERE id = tasks.workspace_id);
