-- Only tasks queued with a recoverable launch request have a snapshot.
ALTER TABLE tasks ADD COLUMN queued_start_json TEXT;
