-- The CODEX_HOME the stored limits of an account were reported from ('' for other CLIs, NULL if never recorded).
ALTER TABLE provider_state ADD COLUMN codex_home TEXT;
