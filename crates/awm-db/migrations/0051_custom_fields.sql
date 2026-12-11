
CREATE TABLE IF NOT EXISTS custom_fields (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  type TEXT NOT NULL CHECK (type IN ('text','number','date','choice','multi_choice','boolean')),
  options TEXT NOT NULL DEFAULT '[]',
  on_card INTEGER NOT NULL DEFAULT 0,
  in_list INTEGER NOT NULL DEFAULT 0,
  filterable INTEGER NOT NULL DEFAULT 0,
  required INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS custom_fields_project_name_uq ON custom_fields(project_id, name);
CREATE INDEX IF NOT EXISTS custom_fields_project_pos_idx ON custom_fields(project_id, position);

CREATE TABLE IF NOT EXISTS task_field_values (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  field_id TEXT NOT NULL REFERENCES custom_fields(id) ON DELETE CASCADE,
  value_text TEXT,
  value_num REAL,
  value_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, field_id)
);
CREATE INDEX IF NOT EXISTS task_field_values_text_idx ON task_field_values(field_id, value_text);
CREATE INDEX IF NOT EXISTS task_field_values_num_idx ON task_field_values(field_id, value_num);

CREATE TRIGGER IF NOT EXISTS search_task_field_values_ai AFTER INSERT ON task_field_values BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'field', new.field_id || ':' || new.task_id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.value_text WHERE new.value_text IS NOT NULL AND (SELECT type FROM custom_fields WHERE id = new.field_id) = 'text' AND (SELECT archived_at FROM custom_fields WHERE id = new.field_id) IS NULL
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_field_values_au AFTER UPDATE OF value_text ON task_field_values BEGIN
  DELETE FROM search_docs WHERE kind = 'field' AND ref_id = new.field_id || ':' || new.task_id AND new.value_text IS NULL;
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'field', new.field_id || ':' || new.task_id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.value_text WHERE new.value_text IS NOT NULL AND (SELECT type FROM custom_fields WHERE id = new.field_id) = 'text' AND (SELECT archived_at FROM custom_fields WHERE id = new.field_id) IS NULL
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_field_values_ad AFTER DELETE ON task_field_values BEGIN
  DELETE FROM search_docs WHERE kind = 'field' AND ref_id = old.field_id || ':' || old.task_id;
END;

CREATE TRIGGER IF NOT EXISTS search_custom_fields_archive AFTER UPDATE OF archived_at ON custom_fields BEGIN
  DELETE FROM search_docs WHERE new.archived_at IS NOT NULL AND kind = 'field' AND substr(ref_id, 1, length(new.id) + 1) = new.id || ':';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'field', v.field_id || ':' || v.task_id, t.project_id, v.task_id, '', v.value_text
  FROM task_field_values v JOIN tasks t ON t.id = v.task_id
  WHERE v.field_id = new.id AND v.value_text IS NOT NULL
    AND new.archived_at IS NULL AND old.archived_at IS NOT NULL AND new.type = 'text'
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
