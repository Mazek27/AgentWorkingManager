
ALTER TABLE projects ADD COLUMN key TEXT;
ALTER TABLE projects ADD COLUMN next_task_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN number INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS projects_key_uq ON projects(key COLLATE NOCASE) WHERE key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_project_number_uq ON tasks(project_id, number) WHERE number IS NOT NULL;
