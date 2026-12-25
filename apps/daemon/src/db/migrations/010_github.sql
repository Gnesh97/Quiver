-- The GitHub issue a task came from and the pull request opened for it.
ALTER TABLE tasks ADD COLUMN issue_number INTEGER;
ALTER TABLE tasks ADD COLUMN pr_number INTEGER;
ALTER TABLE tasks ADD COLUMN pr_url TEXT;
-- The GitHub id of a fetched review comment, so it is taken in once.
ALTER TABLE diff_comments ADD COLUMN external_id TEXT;
CREATE UNIQUE INDEX diff_comments_external ON diff_comments (task_id, external_id) WHERE external_id IS NOT NULL;
