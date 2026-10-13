import { SEARCH_MARK_END, SEARCH_MARK_START, parseTaskKey, type SearchHit, type SearchQuery, type SearchResult, type Status } from '@awm/shared';
import type { VisibleProjects } from './access.js';
import type { ServiceContext } from './context.js';

export type SearchService = ReturnType<typeof createSearchService>;

/** bm25 column weights of `search_index` (title, body): a hit in a title ranks well above one in the text. */
const TITLE_WEIGHT = 10;
const BODY_WEIGHT = 1;
/** Tokens around a match in `snippet`. */
const SNIPPET_TOKENS = 16;

/** Looks like an AWM id (nanoid), optionally written as `#id`: also matched exactly against task ids. */
const ID_RE = /^#?([A-Za-z0-9_-]{8,32})$/;

/** A task key (`AWM-12`, any case), optionally written as `#AWM-12` (CONTRACT "Task keys"): matched exactly too. */
const taskKeyOf = (q: string) => parseTaskKey(q.trim().replace(/^#/, ''));

/**
 * The user's words as an FTS5 query: every word must match (AND), each as a quoted prefix (`"word"*`), so FTS5 syntax
 * in the input (`OR`, `NEAR`, `-`, `:`, `*`, quotes) is plain text. Words without a letter or digit are dropped (the
 * tokenizer would leave nothing of them). Returns null when no word is left.
 */
export function ftsQuery(q: string): string | null {
  const words = q
    .split(/\s+/)
    .map((w) => w.replaceAll('"', ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length ? words.map((w) => `"${w}"*`).join(' ') : null;
}

interface HitRow {
  kind: SearchHit['kind'];
  id: string;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  taskKey: string | null;
  taskStatus: Status | null;
  archivedAt: string | null;
  title: string;
  snippet: string;
  fromName: string | null;
}

/** FTS5 `snippet` falls back to the start of the text when only the title matched: such a snippet is dropped. */
const toHit = ({ archivedAt, snippet, ...row }: HitRow): SearchHit => ({
  ...row,
  snippet: snippet.includes(SEARCH_MARK_START) ? snippet : '',
  archived: archivedAt !== null,
});

/**
 * Global full-text search (CONTRACT "Search") over the `search_index` FTS5 table, which triggers keep in sync with
 * tasks, handoffs, subtasks, note entries, task comments, messages, project notes, decisions, task documents and text custom field values (kind `field`, `id` = `<fieldId>:<taskId>`, live fields only: archiving a field drops its docs). Pure read: no activity, no events. Hits of
 * deleted tasks and subtasks are left out; archived tasks are kept (flagged).
 */
export function createSearchService(ctx: ServiceContext) {
  const sqlite = ctx.db.$client;

  const select = `
    SELECT d.kind AS kind, d.ref_id AS id, d.project_id AS projectId, p.name AS projectName, d.task_id AS taskId,
      t.title AS taskTitle, tp.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      highlight(search_index, 0, :start, :end) AS title,
      snippet(search_index, 1, :start, :end, '…', ${SNIPPET_TOKENS}) AS snippet,
      CASE WHEN d.kind = 'message' THEN m.from_name WHEN d.kind = 'comment' THEN COALESCE(c.agent_name, c.user_name) END AS fromName
    FROM search_index
    JOIN search_docs d ON d.id = search_index.rowid
    JOIN projects p ON p.id = d.project_id
    LEFT JOIN tasks t ON t.id = d.task_id
    LEFT JOIN projects tp ON tp.id = t.project_id
    LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
    LEFT JOIN messages m ON d.kind = 'message' AND m.id = d.ref_id
    LEFT JOIN task_comments c ON d.kind = 'comment' AND c.id = d.ref_id
    WHERE search_index MATCH :match
      AND (d.task_id IS NULL OR t.deleted_at IS NULL)
      AND (s.id IS NULL OR s.deleted_at IS NULL)
      AND NOT (d.kind = 'document' AND EXISTS (
        SELECT 1 FROM task_documents td JOIN subtasks ds ON ds.id = td.subtask_id
        WHERE td.id = d.ref_id AND ds.deleted_at IS NOT NULL))
      AND (:projectId IS NULL OR d.project_id = :projectId)
      AND (:visible IS NULL OR d.project_id IN (SELECT value FROM json_each(:visible)))
    ORDER BY bm25(search_index, ${TITLE_WEIGHT}, ${BODY_WEIGHT})
    LIMIT :limit`;

  const exactTask = `
    SELECT 'task' AS kind, t.id AS id, t.project_id AS projectId, p.name AS projectName, t.id AS taskId,
      t.title AS taskTitle, p.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      t.title AS title, '' AS snippet, NULL AS fromName
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.deleted_at IS NULL AND (:projectId IS NULL OR t.project_id = :projectId)
      AND (:visible IS NULL OR t.project_id IN (SELECT value FROM json_each(:visible)))`;
  const byId = `${exactTask} AND t.id = :id`;
  const byKey = `${exactTask} AND p.key = :key COLLATE NOCASE AND t.number = :number`;

  /** `visible`: the projects the caller sees (CONTRACT "Project access"); filtered in SQL so `limit` counts visible hits. */
  function search({ q, limit, projectId }: SearchQuery, visible: VisibleProjects = '*'): SearchResult {
    const vis = visible === '*' ? null : JSON.stringify([...visible]);
    const params = { start: SEARCH_MARK_START, end: SEARCH_MARK_END, projectId: projectId ?? null, limit, visible: vis };
    return sqlite.transaction(() => {
      const idMatch = ID_RE.exec(q);
      const keyMatch = taskKeyOf(q);
      const exact = [
        ...(keyMatch
          ? (sqlite.prepare(byKey).all({ key: keyMatch.projectKey, number: keyMatch.number, projectId: params.projectId, visible: vis }) as HitRow[])
          : []),
        ...(idMatch ? (sqlite.prepare(byId).all({ id: idMatch[1], projectId: params.projectId, visible: vis }) as HitRow[]) : []),
      ];
      const match = ftsQuery(q);
      const found = match ? (sqlite.prepare(select).all({ ...params, match }) as HitRow[]) : [];
      // The task named by its key or id comes first; its own FTS hit (if any) is not repeated.
      const rest = found.filter((h) => !exact.some((e) => h.kind === 'task' && h.id === e.id));
      return { query: q, results: [...exact, ...rest].slice(0, limit).map(toHit) };
    })();
  }

  return { search };
}
