-- The task's branch is on GitHub, with or without a pull request.
ALTER TABLE tasks ADD COLUMN branch_pushed INTEGER NOT NULL DEFAULT 0;
