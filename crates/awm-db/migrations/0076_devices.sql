
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'revoked')),
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token_hash TEXT,
  request_secret_hash TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token_issued_at TEXT,
  rejected_at TEXT,
  revoked_at TEXT,
  last_seen_at TEXT,
  last_ip TEXT,
  user_agent TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_token_hash_uq ON devices(token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS devices_request_secret_hash_uq ON devices(request_secret_hash) WHERE request_secret_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status, created_at);
CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_ip TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_token_hash_uq ON device_sessions(token_hash);
CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_live_uq ON device_sessions(device_id, host) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_device_sessions_device ON device_sessions(device_id, last_seen_at);
CREATE TABLE IF NOT EXISTS device_codes (
  code_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  rd TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_codes_expires ON device_codes(expires_at);
