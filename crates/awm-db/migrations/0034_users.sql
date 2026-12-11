
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  is_bootstrap INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  deactivated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS users_name_uq ON users(name);
CREATE UNIQUE INDEX IF NOT EXISTS users_token_hash_uq ON users(token_hash);
ALTER TABLE activity ADD COLUMN user_id TEXT;
ALTER TABLE activity ADD COLUMN user_name TEXT;
ALTER TABLE note_entries ADD COLUMN user_id TEXT;
ALTER TABLE note_entries ADD COLUMN user_name TEXT;
ALTER TABLE questions ADD COLUMN to_user_id TEXT REFERENCES users(id);
ALTER TABLE questions ADD COLUMN answered_by_user_id TEXT REFERENCES users(id);
ALTER TABLE messages ADD COLUMN from_user_id TEXT REFERENCES users(id);
