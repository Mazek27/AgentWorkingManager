
ALTER TABLE project_digests ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_digests ADD COLUMN last_error TEXT;
ALTER TABLE project_digests ADD COLUMN last_failed_at TEXT;
