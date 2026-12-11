import { canonicalTimeZone, DEFAULT_AUTO_RESUME, DEFAULT_PROJECT_GATES } from '@awm/shared';
import type BetterSqlite3 from 'better-sqlite3';
import { healTaskKeys } from './task-keys.js';

/**
 * Upserts one `search_docs` row from a trigger (`kind` a literal; ref, project, task, title, body and `when` are SQL
 * expressions). The SELECT always has a WHERE: SQLite needs one before ON CONFLICT in an INSERT ... SELECT.
 */
const searchUpsert = (
  kind: string,
  ref: string,
  project: string,
  task: string,
  title: string,
  body: string,
  when = 'true',
) => `
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT '${kind}', ${ref}, ${project}, ${task}, ${title}, ${body} WHERE ${when}
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;`;

/** Whitespace `trim` strips around the joined search text (tab, newlines, space). */
const WS = 'char(9, 10, 13, 32)';

/** The searchable text of a task handoff (`summary` JSON: changed + remaining); '' when absent or not valid JSON. */
const handoffText = (row: string) =>
  `(CASE WHEN json_valid(${row}.summary) THEN trim(coalesce(json_extract(${row}.summary, '$.changed'), '') || char(10) || coalesce(json_extract(${row}.summary, '$.remaining'), ''), ${WS}) ELSE '' END)`;

const taskBody = (row: string) =>
  `trim(coalesce(${row}.description, '') || char(10) || coalesce(${row}.notes, ''), ${WS})`;
const projectOfTask = (taskId: string) => `(SELECT project_id FROM tasks WHERE id = ${taskId})`;

/** Index statements for one task row (`new`): the task document, and the handoff document when it has text. */
const indexTask = (row: string) => `
  ${searchUpsert('task', `${row}.id`, `${row}.project_id`, `${row}.id`, `${row}.title`, taskBody(row))}
  DELETE FROM search_docs WHERE kind = 'handoff' AND ref_id = ${row}.id AND ${handoffText(row)} = '';
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', ${row}.id, ${row}.project_id, ${row}.id, ${row}.title, ${handoffText(row)} WHERE ${handoffText(row)} <> ''
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;`;

const SEARCH_INDEX_SQL = `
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

CREATE TRIGGER IF NOT EXISTS search_tasks_ai AFTER INSERT ON tasks BEGIN${indexTask('new')}
END;
CREATE TRIGGER IF NOT EXISTS search_tasks_au AFTER UPDATE OF title, description, notes, summary, project_id ON tasks BEGIN${indexTask('new')}
  UPDATE search_docs SET project_id = new.project_id WHERE task_id = new.id AND project_id <> new.project_id;
END;
CREATE TRIGGER IF NOT EXISTS search_tasks_ad AFTER DELETE ON tasks BEGIN
  DELETE FROM search_docs WHERE task_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_subtasks_ai AFTER INSERT ON subtasks BEGIN${searchUpsert('subtask', 'new.id', projectOfTask('new.task_id'), 'new.task_id', 'new.title', "coalesce(new.notes, '')")}
END;
CREATE TRIGGER IF NOT EXISTS search_subtasks_au AFTER UPDATE OF title, notes, task_id ON subtasks BEGIN${searchUpsert('subtask', 'new.id', projectOfTask('new.task_id'), 'new.task_id', 'new.title', "coalesce(new.notes, '')")}
END;
CREATE TRIGGER IF NOT EXISTS search_subtasks_ad AFTER DELETE ON subtasks BEGIN
  DELETE FROM search_docs WHERE kind = 'subtask' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_note_entries_ai AFTER INSERT ON note_entries BEGIN${searchUpsert('note', 'new.id', projectOfTask('new.task_id'), 'new.task_id', "''", 'new.body')}
END;
CREATE TRIGGER IF NOT EXISTS search_note_entries_au AFTER UPDATE OF body ON note_entries BEGIN${searchUpsert('note', 'new.id', projectOfTask('new.task_id'), 'new.task_id', "''", 'new.body')}
END;
CREATE TRIGGER IF NOT EXISTS search_note_entries_ad AFTER DELETE ON note_entries BEGIN
  DELETE FROM search_docs WHERE kind = 'note' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_messages_ai AFTER INSERT ON messages BEGIN${searchUpsert('message', 'new.id', 'new.project_id', 'NULL', "''", 'new.text')}
END;
CREATE TRIGGER IF NOT EXISTS search_messages_ad AFTER DELETE ON messages BEGIN
  DELETE FROM search_docs WHERE kind = 'message' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_project_notes_ai AFTER INSERT ON project_notes BEGIN${searchUpsert('project_notes', 'new.project_id', 'new.project_id', 'NULL', "''", 'new.text', "new.text <> ''")}
END;
CREATE TRIGGER IF NOT EXISTS search_project_notes_au AFTER UPDATE OF text ON project_notes BEGIN
  DELETE FROM search_docs WHERE kind = 'project_notes' AND ref_id = new.project_id AND new.text = '';${searchUpsert('project_notes', 'new.project_id', 'new.project_id', 'NULL', "''", 'new.text', "new.text <> ''")}
END;
CREATE TRIGGER IF NOT EXISTS search_project_notes_ad AFTER DELETE ON project_notes BEGIN
  DELETE FROM search_docs WHERE kind = 'project_notes' AND ref_id = old.project_id;
END;

INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'task', t.id, t.project_id, t.id, t.title, ${taskBody('t')} FROM tasks t;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'handoff', t.id, t.project_id, t.id, t.title, ${handoffText('t')} FROM tasks t WHERE ${handoffText('t')} <> '';
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'subtask', s.id, t.project_id, s.task_id, s.title, coalesce(s.notes, '') FROM subtasks s JOIN tasks t ON t.id = s.task_id;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'note', n.id, t.project_id, n.task_id, '', n.body FROM note_entries n JOIN tasks t ON t.id = n.task_id;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'message', m.id, m.project_id, NULL, '', m.text FROM messages m;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'project_notes', p.project_id, p.project_id, NULL, '', p.text FROM project_notes p WHERE p.text <> '';
`;

/** Decisions are indexed as "ADR-<n> <title>" with context, decision and consequences as the text (task_id stays NULL). */
const decisionTitle = (row: string) => `('ADR-' || ${row}.number || ' ' || ${row}.title)`;
const decisionBody = (row: string) =>
  `trim(coalesce(${row}.context, '') || char(10) || ${row}.decision || char(10) || coalesce(${row}.consequences, ''), ${WS})`;

const SEARCH_DECISIONS_DOCUMENTS_SQL = `
CREATE TRIGGER IF NOT EXISTS search_decisions_ai AFTER INSERT ON decisions BEGIN${searchUpsert('decision', 'new.id', 'new.project_id', 'NULL', decisionTitle('new'), decisionBody('new'))}
END;
CREATE TRIGGER IF NOT EXISTS search_decisions_au AFTER UPDATE OF number, title, context, decision, consequences, project_id ON decisions BEGIN${searchUpsert('decision', 'new.id', 'new.project_id', 'NULL', decisionTitle('new'), decisionBody('new'))}
END;
CREATE TRIGGER IF NOT EXISTS search_decisions_ad AFTER DELETE ON decisions BEGIN
  DELETE FROM search_docs WHERE kind = 'decision' AND ref_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS search_task_documents_ai AFTER INSERT ON task_documents BEGIN${searchUpsert('document', 'new.id', 'new.project_id', 'new.task_id', 'new.name', 'new.content')}
END;
CREATE TRIGGER IF NOT EXISTS search_task_documents_au AFTER UPDATE OF name, content, task_id, project_id ON task_documents BEGIN${searchUpsert('document', 'new.id', 'new.project_id', 'new.task_id', 'new.name', 'new.content')}
END;
CREATE TRIGGER IF NOT EXISTS search_task_documents_ad AFTER DELETE ON task_documents BEGIN
  DELETE FROM search_docs WHERE kind = 'document' AND ref_id = old.id;
END;

INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'decision', d.id, d.project_id, NULL, ${decisionTitle('d')}, ${decisionBody('d')} FROM decisions d WHERE true
  ON CONFLICT (kind, ref_id) DO NOTHING;
INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'document', x.id, x.project_id, x.task_id, x.name, x.content FROM task_documents x WHERE true
  ON CONFLICT (kind, ref_id) DO NOTHING;
`;

/**
 * 0060: task comments and their mentions (CONTRACT "Comments"), and the `comment` search kind. A deleted comment
 * (`deleted_at` set, body blanked) leaves the index. Exported for the migration test.
 */
export const TASK_COMMENTS_SQL = `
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

CREATE TRIGGER IF NOT EXISTS search_task_comments_ai AFTER INSERT ON task_comments BEGIN${searchUpsert('comment', 'new.id', projectOfTask('new.task_id'), 'new.task_id', "''", 'new.body', 'new.deleted_at IS NULL')}
END;
CREATE TRIGGER IF NOT EXISTS search_task_comments_au AFTER UPDATE OF body, deleted_at ON task_comments BEGIN
  DELETE FROM search_docs WHERE kind = 'comment' AND ref_id = new.id AND new.deleted_at IS NOT NULL;${searchUpsert('comment', 'new.id', projectOfTask('new.task_id'), 'new.task_id', "''", 'new.body', 'new.deleted_at IS NULL')}
END;
CREATE TRIGGER IF NOT EXISTS search_task_comments_ad AFTER DELETE ON task_comments BEGIN
  DELETE FROM search_docs WHERE kind = 'comment' AND ref_id = old.id;
END;
`;

/** Search ref of one task's value of one field: `<fieldId>:<taskId>`. */
const fieldValueRef = (row: string) => `${row}.field_id || ':' || ${row}.task_id`;
/** True when the field is a live (not archived) `text` field: only those values are indexed. */
const isLiveTextField = (fieldId: string) =>
  `(SELECT type FROM custom_fields WHERE id = ${fieldId}) = 'text' AND (SELECT archived_at FROM custom_fields WHERE id = ${fieldId}) IS NULL`;
/** Search docs of one field (`ref_id` starts with `<fieldId>:`). */
const docsOfField = (fieldId: string) =>
  `kind = 'field' AND substr(ref_id, 1, length(${fieldId}) + 1) = ${fieldId} || ':'`;

const CUSTOM_FIELDS_SQL = `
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

CREATE TRIGGER IF NOT EXISTS search_task_field_values_ai AFTER INSERT ON task_field_values BEGIN${searchUpsert('field', fieldValueRef('new'), projectOfTask('new.task_id'), 'new.task_id', "''", 'new.value_text', `new.value_text IS NOT NULL AND ${isLiveTextField('new.field_id')}`)}
END;
CREATE TRIGGER IF NOT EXISTS search_task_field_values_au AFTER UPDATE OF value_text ON task_field_values BEGIN
  DELETE FROM search_docs WHERE kind = 'field' AND ref_id = ${fieldValueRef('new')} AND new.value_text IS NULL;${searchUpsert('field', fieldValueRef('new'), projectOfTask('new.task_id'), 'new.task_id', "''", 'new.value_text', `new.value_text IS NOT NULL AND ${isLiveTextField('new.field_id')}`)}
END;
CREATE TRIGGER IF NOT EXISTS search_task_field_values_ad AFTER DELETE ON task_field_values BEGIN
  DELETE FROM search_docs WHERE kind = 'field' AND ref_id = ${fieldValueRef('old')};
END;

CREATE TRIGGER IF NOT EXISTS search_custom_fields_archive AFTER UPDATE OF archived_at ON custom_fields BEGIN
  DELETE FROM search_docs WHERE new.archived_at IS NOT NULL AND ${docsOfField('new.id')};
  INSERT INTO search_docs (kind, ref_id, project_id, task_id, title, body)
  SELECT 'field', ${fieldValueRef('v')}, t.project_id, v.task_id, '', v.value_text
  FROM task_field_values v JOIN tasks t ON t.id = v.task_id
  WHERE v.field_id = new.id AND v.value_text IS NOT NULL
    AND new.archived_at IS NULL AND old.archived_at IS NOT NULL AND new.type = 'text'
  ON CONFLICT (kind, ref_id) DO UPDATE SET
    project_id = excluded.project_id, task_id = excluded.task_id, title = excluded.title, body = excluded.body;
END;
`;

export interface Migration {
  id: string;
  /** DDL, run in the migration's IMMEDIATE transaction. */
  sql: string;
  /** A programmatic step after `sql` in the same transaction (rebuilds that read the current schema). */
  run?: (sqlite: BetterSqlite3.Database) => void;
  /**
   * Run with `foreign_keys = OFF` (a table rebuild, SQLite's ALTER TABLE procedure: dropping the old table must not
   * cascade); `foreign_key_check` must be clean before the commit, and the previous setting is restored afterwards.
   */
  foreignKeysOff?: boolean;
}

const TASK_STATUS_CHECK_V0 = "CHECK (status IN ('todo', 'in_progress', 'done', 'blocked'))";
const TASK_STATUS_CHECK_V1 = "CHECK (status IN ('todo', 'in_progress', 'in_review', 'done', 'blocked'))";

/** 0030: rewrites `schedules.timezone` / `project_digests.timezone` to the canonical IANA spelling. */
export function canonicaliseScheduleTimeZones(sqlite: BetterSqlite3.Database): void {
  for (const table of ['schedules', 'project_digests']) {
    const rows = sqlite.prepare(`SELECT rowid AS id, timezone FROM ${table}`).all() as {
      id: number;
      timezone: string;
    }[];
    const update = sqlite.prepare(`UPDATE ${table} SET timezone = ? WHERE rowid = ?`);
    for (const row of rows) {
      const canonical = canonicalTimeZone(row.timezone);
      if (canonical !== row.timezone) update.run(canonical, row.id);
    }
  }
}

/**
 * Rebuilds `tasks` with the status CHECK widened by `in_review` (CONTRACT "Review gate"). The new table is created
 * from the stored DDL (so columns added by any earlier migration are kept, in order), rows are copied with
 * `SELECT *`, and the table's indexes and triggers are recreated from their stored SQL. Needs foreign_keys OFF.
 */
export function widenTaskStatusCheck(sqlite: BetterSqlite3.Database): void {
  const ddl = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").pluck().get() as
    | string
    | undefined;
  if (!ddl) throw new Error('widenTaskStatusCheck: table tasks not found');
  if (ddl.includes(TASK_STATUS_CHECK_V1)) return;
  if (!ddl.includes(TASK_STATUS_CHECK_V0)) throw new Error('widenTaskStatusCheck: unexpected tasks.status CHECK');
  const create = ddl
    .replace(TASK_STATUS_CHECK_V0, TASK_STATUS_CHECK_V1)
    .replace(/^CREATE TABLE\s+("tasks"|`tasks`|\[tasks\]|tasks)\s*\(/i, 'CREATE TABLE tasks_rebuild (');
  if (!create.startsWith('CREATE TABLE tasks_rebuild (')) throw new Error('widenTaskStatusCheck: unexpected tasks DDL');
  const dependents = sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'tasks' AND sql IS NOT NULL",
    )
    .pluck()
    .all() as string[];
  sqlite.exec(create);
  sqlite.exec('INSERT INTO tasks_rebuild SELECT * FROM tasks');
  sqlite.exec('DROP TABLE tasks');
  sqlite.exec('ALTER TABLE tasks_rebuild RENAME TO tasks');
  for (const sql of dependents) sqlite.exec(sql);
}

type BackfillStep = { title: string; estimate: unknown; model: unknown };

/** JSON.parse that yields undefined for invalid JSON (a corrupt column is treated as not written). */
function parseJson(text: unknown): unknown {
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Migration 0064: write `task_templates.steps` from `subtasks` where it is missing or its titles diverge. */
function backfillTemplateSteps(sqlite: BetterSqlite3.Database): void {
  const rows = sqlite.prepare('SELECT id, subtasks, steps FROM task_templates').all() as {
    id: string;
    subtasks: string;
    steps: string | null;
  }[];
  const update = sqlite.prepare('UPDATE task_templates SET steps = ? WHERE id = ?');
  for (const row of rows) {
    const titles = parseJson(row.subtasks);
    if (!Array.isArray(titles) || !titles.every((t) => typeof t === 'string')) continue; // nothing to derive from
    const parsed = parseJson(row.steps);
    const stored = Array.isArray(parsed) ? (parsed as unknown[]) : null;
    const titleAt = (i: number): unknown => {
      const s = stored?.[i];
      return s !== null && typeof s === 'object' ? (s as { title?: unknown }).title : undefined;
    };
    if (stored && stored.length === titles.length && titles.every((t, i) => titleAt(i) === t)) continue; // consistent
    const steps: BackfillStep[] = titles.map((title, i) => {
      if (titleAt(i) !== title) return { title, estimate: null, model: null };
      const at = stored![i] as { estimate?: unknown; model?: unknown };
      return { title, estimate: at.estimate ?? null, model: at.model ?? null };
    });
    update.run(JSON.stringify(steps), row.id);
  }
}

/** The columns of `task_templates` kept by migration 0070, in table order (every column but `subtasks`). */
const TEMPLATE_COLUMNS_V2 = [
  'id',
  'project_id',
  'name',
  'description',
  'created_at',
  'updated_at',
  'label_ids',
  'task_description',
  'criteria',
  'priority',
  'estimate',
  'steps',
] as const;

/**
 * Migration 0070: rebuilds `task_templates` without `subtasks` and with `steps TEXT NOT NULL DEFAULT '[]'`. First runs
 * the 0064 backfill again (a DB that skipped it, or a row an old colour wrote since), then writes `'[]'` to any row
 * whose `steps` is still not a JSON array (its `subtasks` were unusable too), so the NOT NULL copy cannot fail. The new
 * table is written out explicitly (constraints, defaults and the projects FK as before, minus `subtasks`); rows are
 * copied by column name and the table's indexes and triggers are recreated from their stored SQL (the unique
 * `(project_id, name)` index keeps its NOCASE through the column collation). Needs foreign_keys OFF: dropping the old
 * table must not SET NULL `schedules.template_id`. Throws on an unexpected column set, so no column is lost silently.
 */
export function dropTemplateSubtasks(sqlite: BetterSqlite3.Database): void {
  const cols = (sqlite.pragma('table_info(task_templates)') as { name: string }[]).map((c) => c.name);
  if (!cols.includes('subtasks')) return; // already rebuilt
  const expected = [...TEMPLATE_COLUMNS_V2, 'subtasks'].sort();
  if (JSON.stringify([...cols].sort()) !== JSON.stringify(expected)) {
    throw new Error(`dropTemplateSubtasks: unexpected task_templates columns ${cols.join(', ')}`);
  }
  backfillTemplateSteps(sqlite);
  const rows = sqlite.prepare('SELECT id, steps FROM task_templates').all() as { id: string; steps: string | null }[];
  const clear = sqlite.prepare("UPDATE task_templates SET steps = '[]' WHERE id = ?");
  for (const row of rows) if (!Array.isArray(parseJson(row.steps))) clear.run(row.id);

  const dependents = sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'task_templates' AND sql IS NOT NULL",
    )
    .pluck()
    .all() as string[];
  if (dependents.some((sql) => /\bsubtasks\b/.test(sql))) {
    throw new Error('dropTemplateSubtasks: an index or trigger on task_templates uses subtasks');
  }
  sqlite.exec(`
CREATE TABLE task_templates_rebuild (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  label_ids TEXT NOT NULL DEFAULT '[]',
  task_description TEXT,
  criteria TEXT NOT NULL DEFAULT '[]',
  priority TEXT,
  estimate TEXT,
  steps TEXT NOT NULL DEFAULT '[]'
)`);
  const list = TEMPLATE_COLUMNS_V2.join(', ');
  sqlite.exec(`INSERT INTO task_templates_rebuild (${list}) SELECT ${list} FROM task_templates`);
  sqlite.exec('DROP TABLE task_templates');
  sqlite.exec('ALTER TABLE task_templates_rebuild RENAME TO task_templates');
  for (const sql of dependents) sqlite.exec(sql);
}

// Embedded so the build needs no asset copying. Append new entries; never edit applied ones.
export const MIGRATIONS: Migration[] = [
  {
    id: '0000_init',
    sql: `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  root_path TEXT,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_label TEXT,
  registered_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agents_project_name_uq ON agents(project_id, name);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done', 'blocked')),
  assigned_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  notes TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id);

CREATE TABLE IF NOT EXISTS subtasks (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'done', 'blocked')),
  notes TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS subtasks_task_idx ON subtasks(task_id);

CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  task_id TEXT,
  subtask_id TEXT,
  agent_id TEXT,
  agent_name TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_task_idx ON activity(task_id);
CREATE INDEX IF NOT EXISTS activity_project_idx ON activity(project_id);
`,
  },
  {
    id: '0001_task_dependencies',
    sql: `
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS task_dependencies_dep_idx ON task_dependencies(depends_on_task_id);
`,
  },
  {
    // Silent backfill: agents idle for over the default 15 min start stale, without activity rows.
    id: '0002_agent_stale_at',
    sql: `
ALTER TABLE agents ADD COLUMN stale_at TEXT;
UPDATE agents SET stale_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE last_seen_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-15 minutes');
`,
  },
  {
    id: '0003_questions',
    sql: `
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE SET NULL,
  asked_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  question TEXT NOT NULL,
  options TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
  answer TEXT,
  answered_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  answered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS questions_task_idx ON questions(task_id);
CREATE INDEX IF NOT EXISTS questions_project_status_idx ON questions(project_id, status);
`,
  },
  {
    // seq is the read-cursor target: AUTOINCREMENT so it is never reused after retention deletes rows.
    id: '0004_messages',
    sql: `
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id),
  from_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  from_name TEXT,
  to_agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  to_name TEXT,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_project_seq_idx ON messages(project_id, seq);
CREATE INDEX IF NOT EXISTS messages_project_created_idx ON messages(project_id, created_at);

CREATE TABLE IF NOT EXISTS message_cursors (
  agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  last_read_seq INTEGER NOT NULL DEFAULT 0
);
`,
  },
  {
    // JSON {changed, files, remaining, agentId, agentName, createdAt}; existing rows stay NULL (no backfill).
    id: '0005_task_summary',
    sql: `ALTER TABLE tasks ADD COLUMN summary TEXT;`,
  },
  {
    // Linked files / commits as JSON string arrays (CONTRACT "Links"); defaults fill existing rows.
    id: '0006_links',
    sql: `
ALTER TABLE projects ADD COLUMN repo_url TEXT;
ALTER TABLE tasks ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN commits TEXT NOT NULL DEFAULT '[]';
ALTER TABLE subtasks ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
ALTER TABLE subtasks ADD COLUMN commits TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // Project notes (CONTRACT "Project notes"); no backfill: a missing row reads as version 0, notes null.
    id: '0007_project_notes',
    sql: `
CREATE TABLE IF NOT EXISTS project_notes (
  project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_by_agent_id TEXT,
  updated_by_name TEXT,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    // Task templates (CONTRACT "Task templates"): named per-project step lists; name unique per project
    // case-insensitively (the index inherits the column's NOCASE collation). Additive, no backfill.
    id: '0008_task_templates',
    sql: `
CREATE TABLE IF NOT EXISTS task_templates (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT,
  subtasks TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_templates_project_name_uq ON task_templates(project_id, name);
`,
  },
  {
    // Definition of done (CONTRACT "Definition of done"): per-project checklist (JSON DodItem[]) and the
    // per-task snapshot taken at done (JSON DodCheck). No backfill: projects get '[]', tasks NULL (no check).
    id: '0009_definition_of_done',
    sql: `
ALTER TABLE projects ADD COLUMN definition_of_done TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN dod_check TEXT;
`,
  },
  {
    // Archiving (CONTRACT "Archiving"): nullable flag + timestamp. No backfill: existing rows are not archived;
    // the server's first sweep archives old done tasks. Runs once, so the plain ALTER is safe.
    id: '0010_task_archived_at',
    sql: `
ALTER TABLE tasks ADD COLUMN archived_at TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_archived_idx ON tasks(project_id, archived_at);
`,
  },
  {
    // Notes history (CONTRACT "Notes history"): previous notes text per task / subtask. Additive, no backfill
    // (replaced text was never stored); rows cascade with their task / subtask.
    id: '0011_note_versions',
    sql: `
CREATE TABLE IF NOT EXISTS note_versions (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_versions_target_idx ON note_versions(task_id, subtask_id, created_at);
`,
  },
  {
    // Session timeline (CONTRACT "Session timeline"): range reads of a project's activity by time.
    // Index only, idempotent; `activity_project_idx` stays.
    id: '0012_activity_project_created_idx',
    sql: `
CREATE INDEX IF NOT EXISTS activity_project_created_idx ON activity(project_id, created_at);
`,
  },
  {
    // Outgoing webhooks (CONTRACT "Webhooks"): per-project config + a durable delivery outbox written in the
    // same transaction as the activity row. New tables only, no backfill; both cascade from their parent.
    id: '0013_webhooks',
    sql: `
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  format TEXT NOT NULL DEFAULT 'json' CHECK (format IN ('json', 'slack', 'discord', 'ntfy')),
  events TEXT NOT NULL,
  to_statuses TEXT,
  secret TEXT,
  headers TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  disabled_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhooks_project_idx ON webhooks(project_id);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY NOT NULL,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  activity_id TEXT,
  event TEXT NOT NULL,
  envelope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'success', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_until TEXT,
  last_attempt_at TEXT,
  response_status INTEGER,
  response_snippet TEXT,
  error TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS webhook_deliveries_hook_idx ON webhook_deliveries(webhook_id, created_at);
`,
  },
  {
    // GitHub issues (CONTRACT "GitHub integration"): the project's `owner/repo` and the task's link to an issue
    // (`github:owner/repo#123`), unique per project. Additive only; existing rows get NULL, no backfill.
    id: '0014_github_issues',
    sql: `
ALTER TABLE projects ADD COLUMN github_repo TEXT;
ALTER TABLE tasks ADD COLUMN external_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_project_external_ref_uq ON tasks(project_id, external_ref) WHERE external_ref IS NOT NULL;
`,
  },
  {
    // Soft delete (CONTRACT "Soft delete"): tasks / subtasks are moved to the trash instead of being deleted.
    // Additive only; existing rows get NULL (= live). The subtasks FK cascade now fires only on `awm purge`.
    id: '0015_soft_delete',
    sql: `
ALTER TABLE tasks ADD COLUMN deleted_at TEXT;
ALTER TABLE subtasks ADD COLUMN deleted_at TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_deleted_idx ON tasks(project_id, deleted_at);
`,
  },
  {
    // Milestones (CONTRACT "Milestones"): named per-project task groups and the task's membership. Additive only;
    // existing tasks get NULL (no milestone). Deleting a milestone clears the column (ON DELETE SET NULL).
    id: '0016_milestones',
    sql: `
CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT,
  due_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS milestones_project_name_uq ON milestones(project_id, name);
ALTER TABLE tasks ADD COLUMN milestone_id TEXT REFERENCES milestones(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS tasks_project_milestone_idx ON tasks(project_id, milestone_id);
`,
  },
  {
    // Every task create reads `max(position) WHERE project_id = ?`; this index answers it with one seek instead of a
    // scan of the project's tasks (bulk create, CONTRACT "Bulk create"). Index only, no data change.
    id: '0017_tasks_project_position_idx',
    sql: `
CREATE INDEX IF NOT EXISTS tasks_project_position_idx ON tasks(project_id, position);
`,
  },
  {
    // Note entries + task documents (CONTRACT "Note entries", "Documents"): one row per appended note instead of a
    // growing notes column, and named Markdown documents with kept previous versions. New tables only, no backfill
    // (old `[ts] text` paragraphs stay in tasks.notes / subtasks.notes). All cascade from their task / subtask, so
    // `awm purge` removes them; agent columns have no FK (like activity / note_versions).
    id: '0018_note_entries_documents',
    sql: `
CREATE TABLE IF NOT EXISTS note_entries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS note_entries_target_idx ON note_entries(task_id, subtask_id, created_at);

CREATE TABLE IF NOT EXISTS task_documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_documents_target_name_uq ON task_documents(task_id, coalesce(subtask_id, ''), name);
CREATE INDEX IF NOT EXISTS task_documents_project_idx ON task_documents(project_id);

CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES task_documents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_doc_version_uq ON document_versions(document_id, version);
`,
  },
  {
    // Recurring tasks (CONTRACT "Recurring tasks"): per-project cron schedules that create a task per run. New table
    // only. Template / milestone / last task are kept by id and cleared when those are deleted (ON DELETE SET NULL),
    // so a schedule outlives them; the due index serves the scheduler's `enabled AND next_run_at <= now` scan.
    id: '0019_schedules',
    sql: `
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  title TEXT NOT NULL,
  description TEXT,
  template_id TEXT REFERENCES task_templates(id) ON DELETE SET NULL,
  milestone_id TEXT REFERENCES milestones(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS schedules_project_name_uq ON schedules(project_id, name);
CREATE INDEX IF NOT EXISTS schedules_due_idx ON schedules(enabled, next_run_at);
`,
  },
  {
    // Decision log (CONTRACT "Decision log"): per-project ADRs numbered 1, 2, ... (unique per project). New table
    // only. The task link is cleared when `awm purge` hard-deletes the task; `supersedes_id` points at another
    // decision of the project. Author columns have no FK (name denormalised, like activity).
    id: '0020_decisions',
    sql: `
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  context TEXT,
  decision TEXT NOT NULL,
  consequences TEXT,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'accepted', 'rejected', 'superseded')),
  supersedes_id TEXT REFERENCES decisions(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  agent_id TEXT,
  agent_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS decisions_project_number_uq ON decisions(project_id, number);
CREATE INDEX IF NOT EXISTS decisions_task_idx ON decisions(task_id);
`,
  },
  {
    // Agent cleanup (CONTRACT "Agent cleanup"): a per-project setting (JSON, default = off / 30 min / on task done,
    // so existing projects read as DEFAULT_AGENT_CLEANUP) and the soft-removal mark on agents (null = listed).
    id: '0021_agent_cleanup',
    sql: `
ALTER TABLE projects ADD COLUMN agent_cleanup TEXT NOT NULL DEFAULT '{"enabled":false,"idleMinutes":30,"onTaskDone":true}';
ALTER TABLE agents ADD COLUMN removed_at TEXT;
`,
  },
  {
    // Periodic project digest (CONTRACT "Project digest"): one schedule row per project. New table only. The webhook
    // is the delivery target; deleting it removes the setting (ON DELETE CASCADE).
    id: '0022_project_digest',
    sql: `
CREATE TABLE IF NOT EXISTS project_digests (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  last_run_at TEXT NOT NULL,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_digests_due_idx ON project_digests(next_run_at);
`,
  },
  {
    // Review gate (CONTRACT "Review gate"): the per-project switch (existing projects: off) and the task status
    // `in_review`. SQLite cannot alter a CHECK constraint, so `tasks` is rebuilt (foreign keys off while the old
    // table is dropped); rows, columns, indexes and the FKs pointing at it are unchanged. Subtasks keep their CHECK.
    id: '0023_review_gate',
    sql: `
ALTER TABLE projects ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0;
`,
    run: widenTaskStatusCheck,
    foreignKeysOff: true,
  },
  {
    // Leader lease (CONTRACT "Leader lease"): named leases so that only one of several server processes sharing the
    // DB (blue/green deploy) runs the background loops. New table only; `expires_at` is ISO-8601 like every timestamp.
    id: '0024_leases',
    sql: `
CREATE TABLE IF NOT EXISTS leases (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`,
  },
  {
    // Task priority + per-agent WIP limit (CONTRACT "Priority and WIP limit"). Additive only; existing tasks get
    // 'p2' (normal) and existing projects 0 (WIP limit off). The text order p0 < p1 < p2 < p3 is the priority order.
    id: '0025_task_priority_wip',
    sql: `
ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'p2' CHECK (priority IN ('p0', 'p1', 'p2', 'p3'));
ALTER TABLE projects ADD COLUMN wip_limit INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS tasks_project_priority_idx ON tasks(project_id, priority, position);
`,
  },
  {
    // Task labels (CONTRACT "Labels"): per-project named labels (name unique case-insensitively, colour = one of the
    // LABEL_COLORS keys) and the task <-> label join. Templates keep label ids (JSON) so a rename never breaks them.
    // A trashed task keeps its task_labels rows; `awm purge` and a label delete cascade.
    id: '0026_labels',
    sql: `
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS labels_project_name_uq ON labels(project_id, name);
CREATE TABLE IF NOT EXISTS task_labels (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, label_id)
);
CREATE INDEX IF NOT EXISTS task_labels_label_idx ON task_labels(label_id);
ALTER TABLE task_templates ADD COLUMN label_ids TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // Saved views (CONTRACT "Saved views"): a named set of List / Board URL params (JSON) plus the tab it opens.
    // Name unique per project case-insensitively; at most one default per project (partial unique index).
    id: '0027_views',
    sql: `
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
`,
  },
  {
    // Pull requests linked to a task (CONTRACT "Links"): a JSON array of URLs, task-level only (subtasks have none).
    // Existing rows read as `[]`. Lists select only its length (`prCount`). Runs after 0023_review_gate rebuilt `tasks`.
    id: '0028_task_prs',
    sql: `
ALTER TABLE tasks ADD COLUMN prs TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // Measured effort of a subtask (CONTRACT "Subtask effort"): nullable JSON {seconds, inputTokens?, outputTokens?,
    // cacheReadTokens?, measuredAt, agentId}. No backfill: existing rows read as null.
    id: '0029_subtask_effort',
    sql: `
ALTER TABLE subtasks ADD COLUMN effort TEXT;
`,
  },
  {
    // Recurring-task follow-ups (CONTRACT "Recurring tasks"): labels each run's task gets (label ids as JSON, like
    // task_templates.label_ids, so a rename never breaks a schedule) and the failure bookkeeping of the scheduler's
    // backoff / auto-disable. Additive only (old servers ignore the columns); stored time zone names are rewritten to
    // their canonical spelling (`europe/warsaw` -> `Europe/Warsaw`), which every server reads the same way.
    id: '0030_schedule_labels_failures',
    sql: `
ALTER TABLE schedules ADD COLUMN label_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE schedules ADD COLUMN last_error TEXT;
ALTER TABLE schedules ADD COLUMN last_failed_at TEXT;
`,
    run: canonicaliseScheduleTimeZones,
  },
  {
    // Agent roles (CONTRACT "Agent roles"): nullable, additive (expand-safe); existing agents read as null. The CHECK
    // keeps the values to the AGENT_ROLES of @awm/shared.
    id: '0031_agent_role',
    sql: `
ALTER TABLE agents ADD COLUMN role TEXT CHECK (role IS NULL OR role IN ('planner', 'implementer', 'reviewer', 'other'));
`,
  },
  {
    // Root paths (CONTRACT "Root paths"): the other checkouts of a project (another OS or machine on the same board
    // DB) besides root_path. Additive (expand-safe): old servers ignore the column and keep writing root_path only,
    // which stays the primary root. No backfill: '[]' = no other checkout.
    id: '0032_project_root_paths',
    sql: `
ALTER TABLE projects ADD COLUMN root_paths TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // Estimates (CONTRACT "Estimates and actual time"): nullable JSON on tasks and subtasks, a size string ("S" .. "XL")
    // or a number of minutes. Additive (expand-safe): old servers ignore the columns; existing rows read as null.
    id: '0033_estimates',
    sql: `
ALTER TABLE tasks ADD COLUMN estimate TEXT;
ALTER TABLE subtasks ADD COLUMN estimate TEXT;
`,
  },
  {
    // Named users (CONTRACT "Users"): a new table plus nullable attribution columns. Additive (expand-safe): old servers
    // ignore the columns and keep writing nulls (= an anonymous human). The bootstrap user (the server token) is
    // upserted at start, not here: the token lives outside the database.
    id: '0034_users',
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  is_bootstrap INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  deactivated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS users_name_uq ON users(name);
CREATE UNIQUE INDEX IF NOT EXISTS users_token_hash_uq ON users(token_hash);
ALTER TABLE activity ADD COLUMN user_id TEXT;
ALTER TABLE activity ADD COLUMN user_name TEXT;
ALTER TABLE note_entries ADD COLUMN user_id TEXT;
ALTER TABLE note_entries ADD COLUMN user_name TEXT;
ALTER TABLE questions ADD COLUMN to_user_id TEXT REFERENCES users(id);
ALTER TABLE questions ADD COLUMN answered_by_user_id TEXT REFERENCES users(id);
ALTER TABLE messages ADD COLUMN from_user_id TEXT REFERENCES users(id);
`,
  },
  {
    // Search index (CONTRACT "Search"): one `search_docs` row per searchable thing, an FTS5 external-content table over
    // it, and triggers on the source tables, so every writer (services, time travel, purge, the previous release during
    // a blue/green deploy) keeps it current. Additive (expand-safe): new tables and triggers only, then a backfill.
    // `search_docs.id` is an INTEGER PRIMARY KEY because VACUUM may renumber the rowids of the text-keyed sources.
    id: '0035_search_index',
    sql: SEARCH_INDEX_SQL,
  },
  {
    // Named users (CONTRACT "Users"), part 2: the user of a human-written document, document version, decision and
    // notes version. Additive (expand-safe): nullable columns, old servers keep writing nulls (= an anonymous human).
    // The handoff summary is JSON in `tasks.summary` and needs no column.
    id: '0036_user_attribution',
    sql: `
ALTER TABLE task_documents ADD COLUMN user_id TEXT;
ALTER TABLE task_documents ADD COLUMN user_name TEXT;
ALTER TABLE document_versions ADD COLUMN user_id TEXT;
ALTER TABLE document_versions ADD COLUMN user_name TEXT;
ALTER TABLE decisions ADD COLUMN user_id TEXT;
ALTER TABLE decisions ADD COLUMN user_name TEXT;
ALTER TABLE note_versions ADD COLUMN user_id TEXT;
ALTER TABLE note_versions ADD COLUMN user_name TEXT;
`,
  },
  {
    // Web Push (CONTRACT "Web Push"): one row per browser push subscription (board-wide, keyed by its endpoint), with the
    // notification kinds it wants. Additive (expand-safe): a new table only; old servers never read it.
    id: '0037_push_subscriptions',
    sql: `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  kinds TEXT NOT NULL,
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS push_subscriptions_endpoint_uq ON push_subscriptions(endpoint);
`,
  },
  {
    // Search (CONTRACT "Search"): decisions (ADRs) and task documents join the `search_docs` index, with the same
    // trigger pattern as 0035, plus a backfill of existing rows. Additive (expand-safe): triggers and index rows only;
    // an older server ignores the new kinds.
    id: '0038_search_decisions_documents',
    sql: SEARCH_DECISIONS_DOCUMENTS_SQL,
  },
  {
    // Digest schedule failure bookkeeping (backoff / auto-disable like recurring schedules, CONTRACT "Project digest").
    // Additive (expand-safe): defaulted / nullable columns; old servers ignore them.
    id: '0039_digest_failures',
    sql: `
ALTER TABLE project_digests ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_digests ADD COLUMN last_error TEXT;
ALTER TABLE project_digests ADD COLUMN last_failed_at TEXT;
`,
  },
  {
    // Digest "turned off" notice that outlives the schedule row (deleting the webhook removes the row): one notice per
    // project until dismissed or the schedule is saved again. Additive (expand-safe): a new table; old servers ignore it.
    id: '0040_digest_notices',
    sql: `
CREATE TABLE IF NOT EXISTS project_digest_notices (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  webhook_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    // Subtask model (CONTRACT "Subtask model"): which model should execute a step. Additive (expand-safe): a nullable
    // column; old servers ignore it.
    id: '0041_subtask_model',
    sql: `
ALTER TABLE subtasks ADD COLUMN model TEXT;
`,
  },
  {
    // Parent tasks (CONTRACT "Parent tasks (epics)"): a task's parent task. Additive (expand-safe): a nullable column +
    // index; old servers ignore it (their purge still works: the FK clears children's parent_id).
    id: '0042_task_parent',
    sql: `
ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks(parent_id);
`,
  },
  {
    // Task keys (CONTRACT "Task keys"): a board-wide unique project key (`AWM`) and a per-project task number that is
    // never reused (`AWM-12`), backfilled in creation order. Additive (expand-safe): nullable / defaulted columns and
    // partial unique indexes; an old server inserts rows without them, and the new one fills those at boot.
    id: '0043_task_keys',
    sql: `
ALTER TABLE projects ADD COLUMN key TEXT;
ALTER TABLE projects ADD COLUMN next_task_number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN number INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS projects_key_uq ON projects(key COLLATE NOCASE) WHERE key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tasks_project_number_uq ON tasks(project_id, number) WHERE number IS NOT NULL;
`,
    run: (sqlite) => {
      healTaskKeys(sqlite);
    },
  },
  {
    // Task due dates (CONTRACT "Due dates"): a calendar date `YYYY-MM-DD`, null = none. Additive (expand-safe): a
    // nullable column plus a partial index; old servers ignore them (explicit selects). No backfill.
    id: '0044_task_due_date',
    sql: `
ALTER TABLE tasks ADD COLUMN due_date TEXT;
CREATE INDEX IF NOT EXISTS tasks_project_due_idx ON tasks(project_id, due_date) WHERE due_date IS NOT NULL;
`,
  },
  {
    // Project access (CONTRACT "Project access"): per-project visibility (`open` = every user, today's behaviour;
    // `restricted` = only members and admins) and the members table (owner | member). Additive (expand-safe): a
    // defaulted column and a new table, no backfill. During a deploy the old colour ignores both and serves every
    // project, which is harmless until a project is restricted.
    id: '0045_project_access',
    sql: `
ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'open' CHECK (visibility IN ('open', 'restricted'));
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_user_idx ON project_members(user_id);
`,
  },
  {
    // Task relations (CONTRACT "Task relations"): non-blocking "relates" (symmetric) and "duplicates" (task_id is the
    // duplicate, related_task_id the original) links between two tasks of one project. One relation per unordered pair
    // is enforced by the relations service. Additive (expand-safe): a new table plus an index, no backfill; old servers
    // ignore it.
    id: '0046_task_relations',
    sql: `
CREATE TABLE IF NOT EXISTS task_relations (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  related_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('relates', 'duplicates')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, related_task_id),
  CHECK (task_id <> related_task_id)
);
CREATE INDEX IF NOT EXISTS task_relations_related_idx ON task_relations(related_task_id);
`,
  },
  {
    // Agent pause / stop (CONTRACT "Agent pause and stop"): a human pauses an agent (no new work until resumed) or asks
    // it to stop (release its task and end the turn). paused_by is the user name (denormalised). Additive (expand-safe):
    // nullable columns, no backfill; old servers ignore them.
    id: '0047_agent_pause_stop',
    sql: `
ALTER TABLE agents ADD COLUMN paused_at TEXT;
ALTER TABLE agents ADD COLUMN pause_reason TEXT;
ALTER TABLE agents ADD COLUMN paused_by TEXT;
ALTER TABLE agents ADD COLUMN stop_requested_at TEXT;
ALTER TABLE agents ADD COLUMN stop_reason TEXT;
`,
  },
  {
    // Sprints (CONTRACT "Sprints"): time-boxed iterations per project (planned -> active -> completed) and the task's
    // sprint (NULL = backlog). Additive (expand-safe): a new table, a nullable FK column and indexes; old servers ignore
    // them and their inserts leave sprint_id NULL. The partial unique index allows one active sprint per project.
    id: '0048_sprints',
    sql: `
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
`,
  },
  {
    // Invite links (CONTRACT "Invites"): single-use, expiring links that create a user with a role and project
    // memberships. Only the sha256 hex of the token is stored (rotated by resend); the status is derived at read.
    // `project_ids` is a JSON array without FK (a deleted project is skipped on accept). Additive (expand-safe): a new
    // table only, the old colour never touches it. No backfill.
    id: '0049_invites',
    sql: `
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  project_ids TEXT NOT NULL DEFAULT '[]',
  email TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by_user_id TEXT REFERENCES users(id),
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS invites_token_hash_uq ON invites(token_hash);
`,
  },
  {
    // Watchers and notification settings (CONTRACT "Watchers and notifications"). Additive (expand-safe): new tables +
    // a nullable column; old servers ignore them.
    id: '0050_watch_notifications',
    sql: `
CREATE TABLE IF NOT EXISTS task_watchers (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('manual','creator','answer','asked')),
  created_at TEXT NOT NULL,
  unwatched_at TEXT,
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX IF NOT EXISTS task_watchers_user_idx ON task_watchers(user_id);

CREATE TABLE IF NOT EXISTS user_notification_settings (
  user_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL,
  settings TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, scope)
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT NOT NULL,
  task_id TEXT,
  subtask_id TEXT,
  activity_id TEXT,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT NOT NULL,
  actor_name TEXT,
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_unread_idx ON notifications(user_id) WHERE read_at IS NULL;

ALTER TABLE webhooks ADD COLUMN user_id TEXT REFERENCES users(id);
`,
  },
  {
    // Custom fields (CONTRACT "Custom fields"): per-project typed field definitions and one row per set task value,
    // plus search triggers indexing live text values (kind `field`). Additive (expand-safe): new tables, indexes and
    // triggers on the new tables only, no backfill; an older server ignores them (and the new search kind).
    id: '0051_custom_fields',
    sql: CUSTOM_FIELDS_SQL,
  },
  {
    // PR status (CONTRACT "PR status"): cached state + CI result per linked pull request, keyed by the normalised URL
    // stored in `tasks.prs` (two tasks may link one PR), and the project's merge action. Additive (expand-safe): a new
    // table and a defaulted column; old servers ignore both. No backfill: the poller fills the table.
    id: '0052_pr_statuses',
    sql: `
CREATE TABLE IF NOT EXISTS pr_statuses (
  url TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT,
  state TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT 'none',
  head_sha TEXT,
  merged_at TEXT,
  etag TEXT,
  error TEXT,
  fetched_at TEXT NOT NULL,
  checked_at TEXT
);
ALTER TABLE projects ADD COLUMN pr_merge_action TEXT NOT NULL DEFAULT 'none';
`,
  },
  {
    // Due notifications (CONTRACT "Due dates", Notifications): one row per (task, state, due date) already notified, so the
    // scanner never repeats a notification (a changed due date re-arms it). Additive (expand-safe): a new table only;
    // old servers ignore it. No backfill.
    id: '0053_task_due_notifications',
    sql: `
CREATE TABLE IF NOT EXISTS task_due_notifications (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  due_date TEXT NOT NULL,
  notified_at TEXT NOT NULL,
  PRIMARY KEY (task_id, state, due_date)
);
`,
  },
  {
    // Board review (CONTRACT "Board review"): per-project thresholds, the review's own schedule and its last result
    // (JSON ReviewReport). No row = defaults, schedule off. Additive (expand-safe): a new table; old servers ignore it.
    id: '0054_project_reviews',
    sql: `
CREATE TABLE IF NOT EXISTS project_reviews (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  stale_days INTEGER NOT NULL DEFAULT 3,
  question_days INTEGER NOT NULL DEFAULT 2,
  min_steps INTEGER NOT NULL DEFAULT 2,
  duplicate_threshold REAL NOT NULL DEFAULT 0.8,
  allow_proposals INTEGER NOT NULL DEFAULT 0,
  post_message INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  next_run_at TEXT,
  last_result TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_failed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_reviews_due_idx ON project_reviews(next_run_at);
`,
  },
  {
    // Workers (CONTRACT "Workers"): `awm worker` slots (each one a normal agent, plus host / slot / config) and their
    // runs on tasks (one attempt each). phase / outcome are validated by zod only (no CHECK: a new phase needs no table
    // rebuild); label_id has no FK (the label may be deleted, the name is resolved on read). Additive (expand-safe): two
    // new tables plus indexes, no backfill; old servers ignore them.
    id: '0055_workers',
    sql: `
CREATE TABLE IF NOT EXISTS workers (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  slot INTEGER NOT NULL,
  pid INTEGER,
  version TEXT NOT NULL,
  label_id TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  stopped_at TEXT
);
CREATE TABLE IF NOT EXISTS worker_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  phase TEXT NOT NULL,
  phase_at TEXT NOT NULL,
  last_output_at TEXT,
  branch TEXT,
  worktree TEXT,
  session_id TEXT,
  pr_url TEXT,
  outcome TEXT,
  error TEXT,
  escalated INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_worker_runs_open ON worker_runs(agent_id) WHERE outcome IS NULL;
`,
  },
  {
    // PR linking by task key (CONTRACT "Links"): how each PR got onto a task (manual | key-match | plugin), with the
    // key and where it matched; `removed_at` marks a PR a human unlinked so key matching never relinks it. Plus the
    // per-project toggle and the ETag of the last PR list request. Additive (expand-safe): a new table and defaulted /
    // nullable columns; old servers ignore them. No backfill: a PR without a row counts as manual.
    id: '0056_pr_link_sources',
    sql: `
CREATE TABLE IF NOT EXISTS task_pr_sources (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  source TEXT NOT NULL,
  matched_key TEXT,
  matched_in TEXT,
  linked_at TEXT NOT NULL,
  removed_at TEXT,
  PRIMARY KEY (task_id, url)
);
ALTER TABLE projects ADD COLUMN pr_key_match INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN pr_sync_etag TEXT;
`,
  },
  {
    // Semantic search (CONTRACT "Search"): embedding state per `search_docs` row, keyed by `doc_id` =
    // `kind || ':' || ref_id` (stable across a re-index, unlike `search_docs.id`). A doc is dirty when it has no row
    // here or its `content_hash` differs; the embeddings worker fills it. The vectors live in the `search_vec` vec0
    // table, created at runtime by db/vec.ts only when sqlite-vec loads, never here: a process without the extension
    // must still migrate. For the same reason the delete trigger clears only this table, not `search_vec` (the worker
    // prunes orphan vectors). Additive (expand-safe): a new table and a trigger; old servers ignore both.
    id: '0057_search_embeddings',
    sql: `
CREATE TABLE IF NOT EXISTS search_embeddings (
  doc_id TEXT PRIMARY KEY NOT NULL,
  model TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS search_docs_embeddings_ad AFTER DELETE ON search_docs BEGIN
  DELETE FROM search_embeddings WHERE doc_id = old.kind || ':' || old.ref_id;
END;
`,
  },
  {
    // Gates (CONTRACT "Gates"): per-project gate settings (JSON, the DDL default is DEFAULT_PROJECT_GATES so existing
    // projects read as gates off) and the latest gate check of a task (JSON GateCheck, NULL = none recorded).
    // Additive (expand-safe): an old server ignores both columns and the DDL default covers its inserts.
    id: '0058_gates',
    sql: `
ALTER TABLE projects ADD COLUMN gates TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_PROJECT_GATES).replaceAll("'", "''")}';
ALTER TABLE tasks ADD COLUMN gate_check TEXT;
`,
  },
  {
    // Acceptance criteria (CONTRACT "Acceptance criteria"). Additive (expand-safe): a new table only; old servers never
    // read it. Plus the per-project gate `require_criteria` (existing projects: off), a column old servers ignore.
    id: '0059_task_criteria',
    sql: `
CREATE TABLE IF NOT EXISTS task_criteria (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_criteria_task_idx ON task_criteria(task_id, position);
ALTER TABLE projects ADD COLUMN require_criteria INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // Task comments with @mentions (CONTRACT "Comments"): `task_comments`, `comment_mentions` and the search triggers
    // for kind `comment`. Additive (expand-safe): new tables and triggers; an older server ignores them. No backfill.
    id: '0060_task_comments',
    sql: TASK_COMMENTS_SQL,
  },
  {
    // Email channel (CONTRACT "Email"): a nullable `users.email` and the `mail_deliveries` outbox (notification mails,
    // digest mails, test mails, pre-rendered `message` mails to any address; rendered at send time from `payload`).
    // `user_id` is null for a message to a non-user (invite); `kind` has no CHECK (the app validates, so a new kind
    // needs no table rebuild). Additive (expand-safe): one nullable column + a new table; the old colour ignores both.
    // No backfill. The column is added in `run` only when missing, so a rerun on a DB that already has it is a no-op.
    id: '0061_user_email_mail',
    sql: `
CREATE TABLE IF NOT EXISTS mail_deliveries (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id),
  to_email TEXT NOT NULL,
  kind TEXT NOT NULL,
  project_id TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sent','failed')),
  send_after TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_until TEXT,
  last_attempt_at TEXT,
  error TEXT,
  message_id TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS mail_deliveries_due_idx ON mail_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS mail_deliveries_user_idx ON mail_deliveries(user_id, created_at);
`,
    run(sqlite) {
      const cols = sqlite.prepare("SELECT name FROM pragma_table_info('users')").pluck().all() as string[];
      if (!cols.includes('email')) sqlite.exec('ALTER TABLE users ADD COLUMN email TEXT');
    },
  },
  {
    // Rich task templates (CONTRACT "Task templates"): the Markdown description copied into a new task, its acceptance
    // criteria texts (JSON string[]), priority and estimate (JSON size string or minutes); NULL / '[]' = not set.
    // Additive (expand-safe): an old server ignores the columns and the DDL defaults cover its inserts.
    id: '0062_template_task_fields',
    sql: `
ALTER TABLE task_templates ADD COLUMN task_description TEXT;
ALTER TABLE task_templates ADD COLUMN criteria TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_templates ADD COLUMN priority TEXT;
ALTER TABLE task_templates ADD COLUMN estimate TEXT;
`,
  },
  {
    // Template steps with estimate and model (CONTRACT "Task templates"): `steps` is the JSON TemplateStep[]
    // ({title, estimate, model}); NULL = not written (a row from an old server). Expand step of expand/contract: the
    // server keeps writing `subtasks` (the titles) next to it, and reads `steps` only while its titles equal `subtasks`,
    // so an old server's insert / update (which writes `subtasks` only) still reads right. Dropping `subtasks` is a
    // later contract step. Additive (expand-safe): an old server ignores the column.
    id: '0063_template_steps',
    sql: `
ALTER TABLE task_templates ADD COLUMN steps TEXT;
`,
  },
  {
    // Template steps backfill (CONTRACT "Task templates"): the contract step of 0063. After it the server reads only
    // `steps`, so every row gets `steps` derived exactly as the 0063 server's read did (`effectiveSteps`): one step per
    // `subtasks` title in order, keeping the estimate / model of the stored step at the same index with the same title,
    // else nulls. Only rows whose `steps` is NULL, not a JSON array, or whose titles differ from `subtasks` are written;
    // the others stay byte for byte. No schema change: `subtasks` stays NOT NULL and is still written (titles) until a
    // later migration drops it. Expand-safe: the 0063 colour still running during a blue/green deploy writes both
    // columns consistently (so it never creates a row this would change), and a pre-0063 server no longer runs.
    // Idempotent: a second run finds every row consistent.
    id: '0064_template_steps_backfill',
    sql: '',
    run: (sqlite) => {
      backfillTemplateSteps(sqlite);
    },
  },
  {
    // Sprint capacity (CONTRACT "Sprints"): planned capacity in hours; NULL = unset. Additive (expand-safe): a nullable
    // column that an old server ignores (its inserts leave it NULL).
    id: '0065_sprint_capacity',
    sql: `
ALTER TABLE sprints ADD COLUMN capacity_hours REAL;
`,
  },
  {
    // Worker run exit code (CONTRACT "Workers"): the Claude session's process exit code, stored with the outcome; NULL =
    // unknown (open, killed, no session, older row). Additive (expand-safe): a nullable column an old server ignores.
    id: '0066_worker_run_exit_code',
    sql: `
ALTER TABLE worker_runs ADD COLUMN exit_code INTEGER;
`,
  },
  {
    // Decision votes (CONTRACT "Decision log", Votes): one changeable for/against vote per voter on a proposed
    // decision. Voter = an agent (`agent` + agentId) or a user (`user` + user id; the anonymous UI owner is `ui`); the
    // name is denormalised like activity. Removed with its decision or project (cascade). Additive (expand-safe): a new
    // table only, no backfill; the previous colour ignores it during a blue/green deploy.
    id: '0067_decision_votes',
    sql: `
CREATE TABLE IF NOT EXISTS decision_votes (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  voter_kind TEXT NOT NULL CHECK (voter_kind IN ('agent', 'user')),
  voter_id TEXT NOT NULL,
  voter_name TEXT,
  vote TEXT NOT NULL CHECK (vote IN ('for', 'against')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS decision_votes_voter_uq ON decision_votes(decision_id, voter_kind, voter_id);
CREATE INDEX IF NOT EXISTS decision_votes_decision_idx ON decision_votes(decision_id);
`,
  },
  {
    // Question kind (CONTRACT "Questions"): what the agent needs from the human (decision | approval | info | blocker).
    // Nullable, no CHECK (the app validates against QUESTION_KINDS), no backfill. Additive (expand-safe): an old
    // server ignores the column and its inserts leave it NULL.
    id: '0068_question_kind',
    sql: `
ALTER TABLE questions ADD COLUMN kind TEXT;
`,
  },
  {
    // Commit metadata (CONTRACT "Commit metadata"): subject / author / time per linked commit, keyed by project and the
    // stored lowercase SHA (no FK, like pr_statuses). Additive (expand-safe): a new table only; an older server ignores
    // it. No backfill: add_links (plugin) and the `commit-meta` GitHub job fill it.
    id: '0069_commit_meta',
    sql: `
CREATE TABLE IF NOT EXISTS commit_meta (
  project_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  subject TEXT,
  author TEXT,
  author_login TEXT,
  committed_at TEXT,
  source TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  error TEXT,
  PRIMARY KEY (project_id, sha)
);
`,
  },
  {
    // Drop template subtasks (CONTRACT "Task templates"): the final contract step of 0063 / 0064. `task_templates` is
    // rebuilt without `subtasks` and with `steps TEXT NOT NULL DEFAULT '[]'` (SQLite cannot drop a NOT NULL column in
    // place); rows, the other columns byte for byte, the unique (project_id, name) index and `schedules.template_id`
    // (foreign keys off while the old table is dropped) are kept. `steps` is first re-derived from `subtasks` as in
    // 0064 wherever it is still missing / invalid / diverging, else set to '[]'. NOT expand-safe: a server from before
    // this migration still writes `subtasks`, so its inserts fail on the new table. Needs a planned stop/start deploy
    // (the old colour must not run on the migrated DB, and a rollback to an older image is not possible without a
    // backup restore). Idempotent: a DB without `subtasks` is left as it is.
    id: '0070_template_drop_subtasks',
    sql: '',
    run: dropTemplateSubtasks,
    foreignKeysOff: true,
  },
  {
    // Recent finished worker runs (CONTRACT "Workers"): `workers.list()` reads each slot agent's last
    // WORKER_RECENT_RUNS finished runs (`agent_id = ? AND outcome IS NOT NULL ORDER BY finished_at DESC, started_at
    // DESC LIMIT n`). A partial index on exactly those columns turns the per-slot scan + sort into an index range read.
    // Additive (expand-safe): a new index only; an older server ignores it.
    id: '0071_worker_runs_finished_idx',
    sql: `
CREATE INDEX IF NOT EXISTS idx_worker_runs_finished ON worker_runs(agent_id, finished_at, started_at) WHERE outcome IS NOT NULL;
`,
  },
  {
    // Project leases (CONTRACT "Project leases"): named, TTL-bound mutexes per project (e.g. `merge-deploy`) with a FIFO
    // waiter queue. Not the leader `leases` table of 0024. Additive (expand-safe): two new tables and an index; an
    // older server ignores them.
    id: '0072_project_leases',
    sql: `
CREATE TABLE IF NOT EXISTS project_leases (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  holder_agent_id TEXT NOT NULL,
  task_id TEXT,
  note TEXT,
  ttl_seconds INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS project_lease_waiters (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  note TEXT,
  ttl_seconds INTEGER NOT NULL,
  enqueued_at TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  UNIQUE (project_id, name, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_project_lease_waiters_queue ON project_lease_waiters(project_id, name, enqueued_at);
`,
  },
  {
    // Agent credentials (CONTRACT "Agent credentials"): the sha256 hex of the agent's secret, issued on registration.
    // Nullable, no backfill (NULL = a legacy agent registered before this release; its next registration issues one).
    // Additive (expand-safe): an old server ignores the column and its inserts leave it NULL.
    id: '0073_agent_secret',
    sql: `
ALTER TABLE agents ADD COLUMN secret_hash TEXT;
`,
  },
  {
    // Number reservations (CONTRACT "Number reservations"): per-project named counters (migration number, protocol
    // version, plugin version) and the reservations an agent takes for its task. The partial unique index on active
    // values is the atomic guard against two tasks holding the same number. Additive (expand-safe): two new tables and
    // two indexes; an older server ignores them.
    id: '0074_number_reservations',
    sql: `
CREATE TABLE IF NOT EXISTS project_counters (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  width INTEGER NOT NULL DEFAULT 0,
  floor TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS number_reservations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  counter TEXT NOT NULL,
  value TEXT NOT NULL,
  task_id TEXT,
  agent_id TEXT,
  user_id TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  release_reason TEXT,
  created_at TEXT NOT NULL,
  released_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS number_reservations_active_uq ON number_reservations(project_id, counter, value) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_number_reservations_counter ON number_reservations(project_id, counter, status);
`,
  },
  {
    // Event outbox (CONTRACT "Live updates across processes"): every bus emit of a server or CLI process is
    // inserted here so other processes (blue/green overlap, CLI writes) can relay it to their WebSocket clients.
    // Expand-only: a new table that older servers ignore.
    id: '0075_server_events',
    sql: `
CREATE TABLE IF NOT EXISTS server_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  origin TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_server_events_created ON server_events(created_at);
`,
  },
  {
    // Devices and forward-auth (CONTRACT "Devices and forward-auth"): a phone or tablet registers once, an admin
    // approves it, and it then gets a global device token (cookie `awm_device` on the portal host, or Bearer `awmd_...`)
    // plus one session per service host (cookie `awm_device_session`, `awms_...`). Only sha256 hex hashes of the tokens,
    // the pending request secret and the one-time callback codes are stored. `device_codes` lives in the DB, not memory,
    // because blue/green runs two servers on one DB. Expand-only: three new tables and their indexes, no rebuilds.
    id: '0076_devices',
    sql: `
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'revoked')),
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token_hash TEXT,
  request_secret_hash TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token_issued_at TEXT,
  rejected_at TEXT,
  revoked_at TEXT,
  last_seen_at TEXT,
  last_ip TEXT,
  user_agent TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_token_hash_uq ON devices(token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS devices_request_secret_hash_uq ON devices(request_secret_hash) WHERE request_secret_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(status, created_at);
CREATE TABLE IF NOT EXISTS device_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_ip TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_token_hash_uq ON device_sessions(token_hash);
CREATE UNIQUE INDEX IF NOT EXISTS device_sessions_live_uq ON device_sessions(device_id, host) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_device_sessions_device ON device_sessions(device_id, last_seen_at);
CREATE TABLE IF NOT EXISTS device_codes (
  code_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  rd TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_codes_expires ON device_codes(expires_at);
`,
  },
  {
    // Cancel reason (CONTRACT "Questions"): why / by whom a question was cancelled, from cancel_question {reason}.
    // Nullable, no backfill. Additive (expand-safe): an old server ignores the column.
    id: '0077_question_cancel_reason',
    sql: `
ALTER TABLE questions ADD COLUMN cancel_reason TEXT;
`,
  },
  {
    // Orphan auto-resume settings (JSON AutoResumeSettings). Additive (expand-safe): an old server ignores the column
    // and the DDL default covers its inserts.
    id: '0078_project_auto_resume',
    sql: `
ALTER TABLE projects ADD COLUMN auto_resume TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_AUTO_RESUME)}';
`,
  },
  {
    // Budget warnings (CONTRACT "Budgets"): a default budget per task on the project and an override on the task, in
    // USD. Nullable columns (null = no budget): expand-only, the old server ignores them.
    id: '0079_budget_usd',
    sql: `
ALTER TABLE projects ADD COLUMN budget_usd REAL;
ALTER TABLE tasks ADD COLUMN budget_usd REAL;
`,
  },
  {
    // Test/lint/typecheck results per task (task_checks) and per-project flaky test counters (flaky_tests).
    // failures / retried_pass / task_ids are JSON text. Additive (expand-safe): two new tables, no rebuilds.
    id: '0080_task_checks',
    sql: `
CREATE TABLE IF NOT EXISTS task_checks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id TEXT,
  agent_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('test', 'lint', 'typecheck', 'check')),
  status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
  command TEXT NOT NULL,
  duration_ms INTEGER,
  total INTEGER,
  failures TEXT NOT NULL DEFAULT '[]',
  retried_pass TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_checks_task ON task_checks(task_id, created_at);
CREATE TABLE IF NOT EXISTS flaky_tests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  file TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS flaky_tests_uq ON flaky_tests(project_id, file, name);
`,
  },
  {
    // Advisory path reservations (reserve_paths / release_paths): the paths or glob patterns an agent intends to touch
    // for a task. Overlap with another open task's reservation is only a warning, never an error, so there is no
    // cross-task constraint; one row per (task, pattern). `project_id` is denormalised for the per-project listing the
    // plugin reads; rows go with the task (ON DELETE CASCADE) and are cleared when the task is done or released.
    // Expand-only: one new table and its indexes, an old server ignores it.
    id: '0081_task_path_reservations',
    sql: `
CREATE TABLE IF NOT EXISTS task_path_reservations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  agent_id TEXT,
  pattern TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS task_path_reservations_task_pattern_uq ON task_path_reservations(task_id, pattern);
CREATE INDEX IF NOT EXISTS idx_task_path_reservations_project ON task_path_reservations(project_id);
`,
  },
  {
    // Playbooks: template parameters (JSON TemplateParam[]) and a verification checklist (JSON string[], appended as
    // "Verify: ..." subtasks on create). Defaults '[]', no backfill. Additive (expand-safe): an old server ignores both.
    id: '0082_template_params_verification',
    sql: `
ALTER TABLE task_templates ADD COLUMN params TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_templates ADD COLUMN verification TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    // Daily Features tips reports (tips_reports): one per (project, day); project_id NULL = across all projects.
    // json = structured TipsReportData, markdown = rendered text. Additive (expand-safe): one new table.
    id: '0083_tips_reports',
    sql: `
CREATE TABLE IF NOT EXISTS tips_reports (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  json TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tips_reports_project_day_uq ON tips_reports(COALESCE(project_id, ''), day);
CREATE INDEX IF NOT EXISTS idx_tips_reports_project_day ON tips_reports(project_id, day DESC);
`,
  },
  {
    // Handoff feedback (AWM-616): one thumbs up / down per handoff (identified by task + the summary's createdAt) and
    // rater (user id, '' = anonymous UI), with an optional reason code and comment. Additive (expand-safe): one new
    // table; rows go with the task (ON DELETE CASCADE).
    id: '0084_handoff_feedback',
    sql: `
CREATE TABLE IF NOT EXISTS handoff_feedback (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  handoff_created_at TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT,
  comment TEXT,
  user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS handoff_feedback_uq ON handoff_feedback(task_id, handoff_created_at, COALESCE(user_id, ''));
CREATE INDEX IF NOT EXISTS idx_handoff_feedback_project ON handoff_feedback(project_id, updated_at);
`,
  },
  {
    // The agent that started an agent (a subagent's parent, CONTRACT "Agent parent"): nullable, no backfill (the server
    // derives it from `<parent>/sub-<8 chars>` names on the next registration). No FK, like task_path_reservations
    // .agent_id: agents are never deleted. Additive (expand-safe): an old server ignores the column.
    id: '0085_agent_parent',
    sql: `
ALTER TABLE agents ADD COLUMN parent_agent_id TEXT;
CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_agent_id);
`,
  },
  {
    // One-level comment replies (task_comments.parent_comment_id, nullable) and emoji reactions on comments and
    // messages (reactions). Unique per (target, emoji, author); the anonymous owner = both author ids null. Triggers
    // drop the reactions of a deleted comment / message (task purge cascade, message retention). Additive
    // (expand-safe): an old server ignores the column, the table and the triggers. The column is added in `run` only
    // when missing, so a rerun is a no-op.
    id: '0086_comment_replies_reactions',
    sql: `
CREATE TABLE IF NOT EXISTS reactions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('comment', 'message')),
  target_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  agent_id TEXT,
  user_id TEXT,
  name TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reactions_author_uq
  ON reactions(target_kind, target_id, emoji, COALESCE(agent_id, ''), COALESCE(user_id, ''));
CREATE INDEX IF NOT EXISTS reactions_target_idx ON reactions(target_kind, target_id);
CREATE TRIGGER IF NOT EXISTS reactions_comment_ad AFTER DELETE ON task_comments BEGIN
  DELETE FROM reactions WHERE target_kind = 'comment' AND target_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS reactions_message_ad AFTER DELETE ON messages BEGIN
  DELETE FROM reactions WHERE target_kind = 'message' AND target_id = old.id;
END;
`,
    run(sqlite) {
      const cols = sqlite.prepare("SELECT name FROM pragma_table_info('task_comments')").pluck().all() as string[];
      if (!cols.includes('parent_comment_id'))
        sqlite.exec('ALTER TABLE task_comments ADD COLUMN parent_comment_id TEXT');
    },
  },
  {
    // Tool-call trace opt-in (CONTRACT "Tool-call trace", AWM-611): per-project switch, off for every project.
    // Additive (expand-safe): an old server ignores the column and the DDL default covers its inserts.
    id: '0087_project_tool_trace',
    sql: `
ALTER TABLE projects ADD COLUMN tool_trace INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // What an agent says it is doing (CONTRACT "Agent description", AWM-666). Additive (expand-safe): an old server
    // ignores the column.
    id: '0088_agent_description',
    sql: `
ALTER TABLE agents ADD COLUMN description TEXT;
`,
  },
  {
    // Board-wide runtime settings overriding env / CLI defaults (CONTRACT "Server config", AWM-695). New table, so an
    // old server ignores it (expand-safe).
    id: '0089_server_settings',
    sql: `
CREATE TABLE IF NOT EXISTS server_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    // App types (CONTRACT "App types", AWM-694): per-project named, coloured types (name unique case-insensitively,
    // colour = a LABEL_COLORS key); a task, a milestone and a template carry at most one. A task's effective type is
    // resolved on read (own, else nearest typed ancestor, else milestone). Additive (expand-safe): an old server
    // ignores the table and the columns. The columns are added in `run` only when missing, so a rerun is a no-op.
    id: '0090_app_types',
    sql: `
CREATE TABLE IF NOT EXISTS app_types (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  color TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS app_types_project_name_uq ON app_types(project_id, name);
`,
    run(sqlite) {
      for (const table of ['tasks', 'milestones', 'task_templates']) {
        const cols = sqlite.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[];
        if (!cols.includes('app_type_id'))
          sqlite.exec(`ALTER TABLE ${table} ADD COLUMN app_type_id TEXT REFERENCES app_types(id) ON DELETE SET NULL`);
      }
      sqlite.exec('CREATE INDEX IF NOT EXISTS tasks_app_type_idx ON tasks(app_type_id) WHERE app_type_id IS NOT NULL');
    },
  },
  {
    // Embeddings are gone (ADR-8, AWM-783): drops the `search_vec` vec0 table (with its shadow tables), the embedding
    // state `search_embeddings` and the `search_docs` delete trigger that cleared it. Needs the sqlite-vec module for
    // `search_vec`, loaded by runMigrations (migrate.ts); IF EXISTS makes it a no-op where a table never existed
    // (a database created by the Rust server never has them). Expand/contract: shipped after the image that no longer
    // reads or writes any of them (embeddings off by default, its embedding statements prepared lazily), so the old
    // image of a blue/green switch keeps working on the result.
    id: '0093_drop_search_vec',
    sql: `
DROP TABLE IF EXISTS search_vec;
DROP TRIGGER IF EXISTS search_docs_embeddings_ad;
DROP TABLE IF EXISTS search_embeddings;
`,
  },
];
