
CREATE TABLE IF NOT EXISTS views (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  tab TEXT NOT NULL DEFAULT 'board' CHECK (tab IN ('board', 'list')),
  query TEXT NOT NULL DEFAULT '{}',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS views_project_name_uq ON views(project_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS views_project_default_uq ON views(project_id) WHERE is_default = 1;
