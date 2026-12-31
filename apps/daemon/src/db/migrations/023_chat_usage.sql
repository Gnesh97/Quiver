CREATE TABLE chat_usage (
  chat_session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
  turns INTEGER NOT NULL DEFAULT 0,
  reported_turns INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0
);
-- Older replies reported nothing that was stored, so they count as unreported turns.
INSERT INTO chat_usage (chat_session_id, turns)
  SELECT chat_session_id, COUNT(*) FROM chat_messages WHERE role = 'assistant' GROUP BY chat_session_id;
