
ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'p2' CHECK (priority IN ('p0', 'p1', 'p2', 'p3'));
ALTER TABLE projects ADD COLUMN wip_limit INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS tasks_project_priority_idx ON tasks(project_id, priority, position);
