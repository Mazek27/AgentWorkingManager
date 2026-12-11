
ALTER TABLE tasks ADD COLUMN deleted_at TEXT;
ALTER TABLE subtasks ADD COLUMN deleted_at TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_deleted_idx ON tasks(project_id, deleted_at);
