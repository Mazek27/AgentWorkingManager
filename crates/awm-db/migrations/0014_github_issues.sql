
ALTER TABLE projects ADD COLUMN github_repo TEXT;
ALTER TABLE tasks ADD COLUMN external_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_project_external_ref_uq ON tasks(project_id, external_ref) WHERE external_ref IS NOT NULL;
