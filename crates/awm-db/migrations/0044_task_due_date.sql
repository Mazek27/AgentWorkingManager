
ALTER TABLE tasks ADD COLUMN due_date TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_due_idx ON tasks(project_id, due_date) WHERE due_date IS NOT NULL;
