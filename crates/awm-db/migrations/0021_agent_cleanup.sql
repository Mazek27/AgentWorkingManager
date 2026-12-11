
ALTER TABLE projects ADD COLUMN agent_cleanup TEXT NOT NULL DEFAULT '{"enabled":false,"idleMinutes":30,"onTaskDone":true}';
ALTER TABLE agents ADD COLUMN removed_at TEXT;
