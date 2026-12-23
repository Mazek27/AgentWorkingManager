-- The handoff text also holds the typed items: follow-up titles and reasons, owner actions and what was not verified
-- (with the retro, in the order of the stored JSON). Only text values in the expected shape are listed.
DROP TRIGGER IF EXISTS search_tasks_ai;
CREATE TRIGGER IF NOT EXISTS search_tasks_ai AFTER INSERT ON tasks BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', new.id, new.project_id, new.id, new.title, trim(coalesce(new.description, '') || char(10) || coalesce(new.notes, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  DELETE FROM search_docs WHERE kind = 'handoff' AND ref_id = new.id AND (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', new.id, new.project_id, new.id, new.title, (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) WHERE (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
DROP TRIGGER IF EXISTS search_tasks_au;
CREATE TRIGGER IF NOT EXISTS search_tasks_au AFTER UPDATE OF title, description, notes, summary, project_id ON tasks BEGIN
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', new.id, new.project_id, new.id, new.title, trim(coalesce(new.description, '') || char(10) || coalesce(new.notes, ''), char(9, 10, 13, 32)) WHERE true
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  DELETE FROM search_docs WHERE kind = 'handoff' AND ref_id = new.id AND (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', new.id, new.project_id, new.id, new.title, (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) WHERE (CASE WHEN json_valid(new.summary) THEN trim(coalesce(json_extract(new.summary, '$.changed'), '') || char(10) || coalesce(json_extract(new.summary, '$.remaining'), '') || coalesce((SELECT char(10) || group_concat(j.value, char(10)) FROM json_tree(new.summary) j WHERE j.type = 'text' AND (j.path = '$.retro.friction' OR j.fullkey = '$.retro.notes' OR (j.key IN ('title', 'why') AND j.path LIKE '$.followUps[%]') OR (j.key = 'text' AND j.path LIKE '$.ownerActions[%]') OR (j.path = '$.notVerified' AND typeof(j.key) = 'integer'))), ''), char(9, 10, 13, 32)) ELSE '' END) <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
  UPDATE search_docs SET project_id = new.project_id WHERE task_id = new.id AND project_id <> new.project_id;
END;

-- Backfill through search_tasks_au, only the tasks with typed items (search_docs_au keeps the FTS index in step).
UPDATE tasks SET summary = summary
  WHERE CASE WHEN json_valid(summary) THEN json_array_length(summary, '$.followUps') > 0
    OR json_array_length(summary, '$.ownerActions') > 0 OR json_array_length(summary, '$.notVerified') > 0 ELSE 0 END;
