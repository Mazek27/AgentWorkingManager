
ALTER TABLE tasks ADD COLUMN archived_at TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_archived_idx ON tasks(project_id, archived_at);
