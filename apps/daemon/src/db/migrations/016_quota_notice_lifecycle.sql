ALTER TABLE quota_notices ADD COLUMN id TEXT;
ALTER TABLE quota_notices ADD COLUMN reset_reported INTEGER NOT NULL DEFAULT 0 CHECK (reset_reported IN (0, 1));
ALTER TABLE quota_notices ADD COLUMN view_status TEXT NOT NULL DEFAULT 'cleared'
  CHECK (view_status IN ('warning', 'dismissed', 'cleared'));

UPDATE quota_notices SET id = 'qn_' || lower(hex(randomblob(16)));
CREATE UNIQUE INDEX idx_quota_notice_id ON quota_notices(id);
