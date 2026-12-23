
ALTER TABLE decisions ADD COLUMN topic TEXT;
ALTER TABLE decisions ADD COLUMN limits TEXT;
ALTER TABLE decisions ADD COLUMN valid_until TEXT;
ALTER TABLE decisions ADD COLUMN revoked_at TEXT;
ALTER TABLE questions ADD COLUMN topic TEXT;
