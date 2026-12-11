
ALTER TABLE schedules ADD COLUMN label_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN last_error TEXT;
ALTER TABLE schedules ADD COLUMN last_failed_at TEXT;
