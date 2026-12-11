
CREATE TRIGGER IF NOT EXISTS search_decisions_ai AFTER INSERT ON decisions BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'decision', new.id, new.project_id, NULL, ('ADR-' || new.number || ' ' || new.title), trim(coalesce(new.context, '') || char(10) || new.decision || char(10) || coalesce(new.consequences, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_decisions_au AFTER UPDATE OF number, title, context, decision, consequences, project_id ON decisions BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'decision', new.id, new.project_id, NULL, ('ADR-' || new.number || ' ' || new.title), trim(coalesce(new.context, '') || char(10) || new.decision || char(10) || coalesce(new.consequences, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_decisions_ad AFTER DELETE ON decisions BEGIN
  DELETE FROM search_docs WHERE kind = 'decision' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_task_documents_ai AFTER INSERT ON task_documents BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'document', new.id, new.project_id, new.task_id, new.name, new.content WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_documents_au AFTER UPDATE OF name, content, task_id, project_id ON task_documents BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'document', new.id, new.project_id, new.task_id, new.name, new.content WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
CREATE TRIGGER IF NOT EXISTS search_task_documents_ad AFTER DELETE ON task_documents BEGIN
  DELETE FROM search_docs WHERE kind = 'document' AND ref_id = old.id;
END;

INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'decision', d.id, d.project_id, NULL, ('ADR-' || d.number || ' ' || d.title), trim(coalesce(d.context, '') || char(10) || d.decision || char(10) || coalesce(d.consequences, ''), char(9, 10, 13, 32)) FROM decisions d WHERE true
  ON CONFLICT (kind, ref_id) DO NOTHING;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'document', x.id, x.project_id, x.task_id, x.name, x.content FROM task_documents x WHERE true
  ON CONFLICT (kind, ref_id) DO NOTHING;
