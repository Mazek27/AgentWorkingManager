
ALTER TABLE agents ADD COLUMN stale_at TEXT;
UPDATE agents SET stale_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE last_seen_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 minutes');
