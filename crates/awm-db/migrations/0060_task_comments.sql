
CREATE TABLE IF NOT EXISTS task_comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  user_id TEXT,
  user_name TEXT,
  created_at TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS task_comments_task_idx ON task_comments(task_id, created_at);

CREATE TABLE IF NOT EXISTS comment_mentions (
  comment_id TEXT NOT NULL REFERENCES task_comments(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('user', 'agent')),
  target_id TEXT NOT NULL,
  target_name TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (comment_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS comment_mentions_target_idx ON comment_mentions(target_kind, target_id, created_at);

CREATE TRIGGER IF NOT EXISTS search_task_comments_ai AFTER INSERT ON task_comments BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'comment', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.body WHERE new.deleted_at IS NULL
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_comments_au AFTER UPDATE OF body, deleted_at ON task_comments BEGIN
  DELETE FROM search_docs WHERE kind = 'comment' AND ref_id = new.id AND new.deleted_at IS NOT NULL;
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'comment', new.id, (SELECT project_id FROM tasks WHERE id = new.task_id), new.task_id, '', new.body WHERE new.deleted_at IS NULL
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_comments_ad AFTER DELETE ON task_comments BEGIN
  DELETE FROM search_docs WHERE kind = 'comment' AND ref_id = old.id;
END;
