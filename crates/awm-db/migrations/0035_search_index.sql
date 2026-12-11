
CREATE TABLE IF NOT EXISTS search_docs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  task_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  UNIQUE (kind, ref_id)
);
CREATE INDEX IF NOT EXISTS search_docs_task_idx ON search_docs (task_id);
CREATE INDEX IF NOT EXISTS search_docs_project_idx ON search_docs (project_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
  title, body, content = 'search_docs', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
);
CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
  INSERT INTO search_index (rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
  INSERT INTO search_index (search_index, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER IF NOT EXISTS search_docs_au AFTER UPDATE ON search_docs BEGIN
  INSERT INTO search_index (search_index, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
  INSERT INTO search_index (rowid, title, body) VALUES (new.id, new.title, new.body);
END;

CREATE TRIGGER IF NOT EXISTS search_tasks_ai AFTER INSERT ON tasks BEGIN
  
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', new.id, new.project_id, new.id, new.title, trim(coalesce(new.description, '') || char(10) || coalesce(new.notes, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  DELETE FROM search_docs WHERE kind = 'handoff' AND ref_id = new.id AND (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', new.id, new.project_id, new.id, new.title, (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) WHERE (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_tasks_au AFTER UPDATE OF title, description, notes, summary, project_id ON tasks BEGIN
  
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', new.id, new.project_id, new.id, new.title, trim(coalesce(new.description, '') || char(10) || coalesce(new.notes, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  DELETE FROM search_docs WHERE kind = 'handoff' AND ref_id = new.id AND (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', new.id, new.project_id, new.id, new.title, (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) WHERE (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  UPDATE search_docs SET project_id = new.project_id WHERE task_id = new.id AND project_id <> new.project_id;
END;
CREATE TRIGGER IF NOT EXISTS search_tasks_ad AFTER DELETE ON tasks BEGIN
  DELETE FROM search_docs WHERE task_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_subtasks_ai AFTER INSERT ON subtasks BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'subtask', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, new.title, coalesce(new.notes, '') WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_subtasks_au AFTER UPDATE OF title, notes, task_id ON subtasks BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'subtask', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, new.title, coalesce(new.notes, '') WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_subtasks_ad AFTER DELETE ON subtasks BEGIN
  DELETE FROM search_docs WHERE kind = 'subtask' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_note_entries_ai AFTER INSERT ON note_entries BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'note', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.body WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_note_entries_au AFTER UPDATE OF body ON note_entries BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'note', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.body WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_note_entries_ad AFTER DELETE ON note_entries BEGIN
  DELETE FROM search_docs WHERE kind = 'note' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'message', new.id, new.project_id, NULL, '', new.text WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM search_docs WHERE kind = 'message' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_project_notes_ai AFTER INSERT ON project_notes BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'project_notes', new.project_id, new.project_id, NULL, '', new.text WHERE new.text <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_project_notes_au AFTER UPDATE OF text ON project_notes BEGIN
  DELETE FROM search_docs WHERE kind = 'project_notes' AND ref_id = new.project_id AND new.text = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'project_notes', new.project_id, new.project_id, NULL, '', new.text WHERE new.text <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_project_notes_ad AFTER DELETE ON project_notes BEGIN
  DELETE FROM search_docs WHERE kind = 'project_notes' AND ref_id = old.project_id;
END;

INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', t.id, t.project_id, t.id, t.title, trim(coalesce(t.description, '') || char(10) || coalesce(t.notes, ''), char(9, 10, 13, 32)) FROM tasks t;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', t.id, t.project_id, t.id, t.title, (CASE WHEN json_valid(t.summary) THEN trim(coalesce(json_extract(t.summary, '$.changed'), '') || char(10) || coalesce(json_extract(t.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) FROM tasks t WHERE (CASE WHEN json_valid(t.summary) THEN trim(coalesce(json_extract(t.summary, '$.changed'), '') || char(10) || coalesce(json_extract(t.summary, '$.remaining'), ''), char(9, 10, 13, 32)) ELSE '' END) <> '';
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'subtask', s.id, t.project_id, s.task_id, s.title, coalesce(s.notes, '') FROM subtasks s JOIN tasks t ON t.id = s.task_id;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'note', n.id, t.project_id, n.task_id, '', n.body FROM note_entries n JOIN tasks t ON t.id = n.task_id;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'message', m.id, m.project_id, NULL, '', m.text FROM messages m;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'project_notes', p.project_id, p.project_id, NULL, '', p.text FROM project_notes p WHERE p.text <> '';
