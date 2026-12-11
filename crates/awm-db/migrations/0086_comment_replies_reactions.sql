
CREATE TABLE IF NOT EXISTS reactions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('comment', 'message')),
  target_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  agent_id TEXT,
  user_id TEXT,
  name TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reactions_author_uq
  ON reactions(target_kind, target_id, emoji, COALESCE(agent_id, ''), COALESCE(user_id, ''));
CREATE INDEX IF NOT EXISTS reactions_target_idx ON reactions(target_kind, target_id);
CREATE TRIGGER IF NOT EXISTS reactions_comment_ad AFTER DELETE ON task_comments BEGIN
  DELETE FROM reactions WHERE target_kind = 'comment' AND target_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS reactions_message_ad AFTER DELETE ON messages BEGIN
  DELETE FROM reactions WHERE target_kind = 'message' AND target_id = old.id;
END;
