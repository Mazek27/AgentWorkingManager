
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  project_ids TEXT NOT NULL DEFAULT '[]',
  email TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by_user_id TEXT REFERENCES users(id),
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS invites_token_hash_uq ON invites(token_hash);
