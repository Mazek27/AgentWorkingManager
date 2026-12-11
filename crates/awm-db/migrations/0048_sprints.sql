
CREATE TABLE IF NOT EXISTS sprints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  goal TEXT,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'planned',
  started_at TEXT,
  completed_at TEXT,
  completed_stats TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sprints_project_name_uq ON sprints(project_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS sprints_project_active_uq ON sprints(project_id) WHERE state = 'active';
ALTER TABLE tasks ADD COLUMN sprint_id TEXT REFERENCES sprints(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS tasks_project_sprint_idx ON tasks(project_id, sprint_id);
