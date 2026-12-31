ALTER TABLE tasks ADD COLUMN base_branch TEXT;

UPDATE tasks
SET base_branch = (SELECT main_branch FROM workspaces WHERE id = tasks.workspace_id)
WHERE branch_name IS NOT NULL
   OR worktree_path IS NOT NULL
   OR EXISTS (SELECT 1 FROM checkpoints WHERE task_id = tasks.id);
