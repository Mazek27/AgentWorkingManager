
ALTER TABLE agents ADD COLUMN paused_at TEXT;
ALTER TABLE agents ADD COLUMN pause_reason TEXT;
ALTER TABLE agents ADD COLUMN paused_by TEXT;
ALTER TABLE agents ADD COLUMN stop_requested_at TEXT;
ALTER TABLE agents ADD COLUMN stop_reason TEXT;
