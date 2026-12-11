
CREATE TABLE IF NOT EXISTS task_relations (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  related_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('relates', 'duplicates')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, related_task_id),
  CHECK (task_id <> related_task_id)
);
CREATE INDEX IF NOT EXISTS task_relations_related_idx ON task_relations(related_task_id);
