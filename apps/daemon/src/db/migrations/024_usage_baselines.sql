CREATE TABLE usage_baselines (
  adapter TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  PRIMARY KEY (adapter, external_session_id)
);
