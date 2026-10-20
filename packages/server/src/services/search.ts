import {
  isTaskOrphaned,
  parseTaskKey,
  SEARCH_MARK_END,
  SEARCH_MARK_START,
  type SearchHit,
  type SearchKind,
  type SearchQuery,
  type SearchResult,
  type Status,
} from '@awm/shared';
import { vecAvailable, vecDims } from '../db/vec.js';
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
 * tokenizer would leave nothing of them). Returns null when no word is left. `op: 'OR'` (hybrid candidates) matches any
 * word instead; bm25 still ranks docs with more of the words first.
 */
export function ftsQuery(q: string, op: 'AND' | 'OR' = 'AND'): string | null {
  const words = q
    .split(/\s+/)
    .map((w) => w.replaceAll('"', ''))
    .filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length ? words.map((w) => `"${w}"*`).join(op === 'AND' ? ' ' : ' OR ') : null;
}

/** Hybrid search: candidates taken from each ranking (bm25 and vector KNN) before fusion. */
export const HYBRID_CANDIDATES = 50;
/**
 * A filter passed by at most this many docs runs inside the KNN (`doc_id IN` the docs that pass it): exact, and cheap
 * for a short list (sqlite-vec resolves every listed id; ~5 ms for 2000 ids on 10k vectors of 1024 dims, against
 * ~25 ms for 10k ids and ~9 ms for an unfiltered KNN).
 */
export const HYBRID_PREFILTER_MAX = 2000;
/**
 * KNN `k` tried first for a filter that more docs pass: the nearest {@link HYBRID_FILTERED_CANDIDATES} docs of the
 * whole table, kept when they pass the filter. Exact when at least {@link HYBRID_CANDIDATES} of them pass (or the table
 * has fewer vectors); otherwise the KNN runs again inside the filter.
 */
export const HYBRID_FILTERED_CANDIDATES = 200;
/** Reciprocal Rank Fusion constant: score = Σ 1 / (k + rank), rank from 1. */
export const RRF_K = 60;
/**
 * Per-kind weight multiplied into the fused score: durable knowledge (decisions, handoffs, documents, project notes)
 * first, task work (tasks, notes, subtasks) next, board chatter (messages, task comments) and field values last.
 */
export const KIND_WEIGHTS: Readonly<Record<SearchKind, number>> = {
  decision: 1,
  handoff: 1,
  document: 1,
  project_notes: 1,
  task: 0.8,
  note: 0.8,
  subtask: 0.8,
  message: 0.5,
  comment: 0.5,
  field: 0.5,
};
/**
 * Semantic gate of hybrid search: a candidate whose cosine similarity to the query is below this share of the best
 * candidate's similarity is "far". Relative, because bge-m3 similarities are compressed and their level moves from
 * query to query. Calibrated on live bge-m3 cosines (AWM-397): the top-50 candidates sit at 0.39-0.69, mostly
 * 0.8-0.95 x best; relevant long handoffs go down to ~0.86 x best, while one-word noise (short titles, length bias)
 * sits at 0.85-1.0, so cosine cannot separate them. 0.8-0.88 ranks the same; at 0.9 real answers drop (a rank 1 fell
 * to 27). The gate therefore only demotes the far tail; the length bias is handled by {@link SHORT_KNN_ONLY_CHARS}.
 */
export const SEMANTIC_NEAR_RATIO = 0.8;
/** Fused-score factor of a far candidate (it stays in the results, below the near ones of a similar score). */
export const SEMANTIC_FAR_WEIGHT = 0.25;
/**
 * Length cut of the short KNN-only factor: a hybrid hit that is not a bm25 candidate (it shares no query word) and
 * whose indexed text (trimmed title + trimmed body) is shorter than this many characters gets its fused score
 * multiplied by {@link SHORT_KNN_ONLY_WEIGHT}. Why: bge-m3 has a length bias, a short text gets a high cosine from its
 * shortness alone (short subtask titles sit at 0.85-1.0 x the best cosine, often the best itself), while a long
 * relevant handoff is diluted down to ~0.86 x, so the cosine gate cannot tell them apart (AWM-397). A short doc
 * sharing none of the query words is the noise case; long KNN-only docs are the real semantic answers and stay
 * untouched, and bm25 candidates are exempt (their words back them up). Live eval on the 10 AWM-397 paraphrase queries
 * (AWM-411): no query regressed, MAP@20 .390 -> .450 (MRR .771 -> .773), flat over weights 0.4-0.6 and cuts 100-200;
 * halving KNN-only docs of any length instead makes the cross-lingual query worse.
 */
export const SHORT_KNN_ONLY_CHARS = 150;
/** Fused-score factor of a short KNN-only hit (see {@link SHORT_KNN_ONLY_CHARS}); stacks with the far factor. */
export const SHORT_KNN_ONLY_WEIGHT = 0.5;
/** Characters of the body shown as the snippet of a hit found only by the vector search (no match to highlight). */
export const PLAIN_SNIPPET_CHARS = 200;

/** Embeds the search text; null = no vector (FTS only). Must not throw (the search catches it anyway). */
export type EmbedQuery = (text: string) => Promise<Float32Array | null>;

export interface SearchServiceDeps {
  /** Query embedding for `hybrid` search (default: none, so `hybrid` always falls back to `fts`). */
  embedQuery?: EmbedQuery;
  /** Test hook: overrides {@link HYBRID_PREFILTER_MAX}. */
  prefilterMax?: number;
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
  date: string | null;
}

interface AlertRow {
  id: string;
  status: Status;
  dueDate: string | null;
  agentId: string | null;
  agentName: string | null;
  lastSeenAt: string | null;
  staleAt: string | null;
  openQuestions: number;
}

/** FTS5 `snippet` falls back to the start of the text when only the title matched: such a snippet is dropped. */
const toHit = ({ archivedAt, snippet, ...row }: HitRow): SearchHit => ({
  ...row,
  snippet: snippet.includes(SEARCH_MARK_START) ? snippet : '',
  archived: archivedAt !== null,
});

/** The start of a body as a plain snippet: whitespace collapsed, cut at a word near {@link PLAIN_SNIPPET_CHARS}. */
export function plainSnippet(body: string): string {
  const text = body.replace(/\s+/g, ' ').trim();
  if (text.length <= PLAIN_SNIPPET_CHARS) return text;
  const cut = text.slice(0, PLAIN_SNIPPET_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > PLAIN_SNIPPET_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** `search_docs.kind || ':' || ref_id` (the `search_vec` key) split back; the kind never has a colon. */
const splitDocId = (docId: string): [string, string] | null => {
  const i = docId.indexOf(':');
  return i > 0 ? [docId.slice(0, i), docId.slice(i + 1)] : null;
};
type Ref = { kind: string; id: string };
const docKey = (h: Ref) => `${h.kind}:${h.id}`;

/**
 * Global search (CONTRACT "Search") over the `search_index` FTS5 table, which triggers keep in sync with
 * tasks, handoffs, subtasks, note entries, task comments, messages, project notes, decisions, task documents and text custom field values (kind `field`, `id` = `<fieldId>:<taskId>`, live fields only: archiving a field drops its docs). Pure read: no activity, no events. Hits of
 * deleted tasks and subtasks are left out; archived tasks are kept (flagged).
 *
 * `search` is the synchronous full-text search; `searchHybrid` adds the vector KNN over `search_vec` (db/vec.ts) and
 * fuses both rankings, falling back to `search` whenever no query vector is available. Neither throws because of
 * sqlite-vec or the embedding model.
 */
export function createSearchService(ctx: ServiceContext, deps: SearchServiceDeps = {}) {
  const sqlite = ctx.db.$client;

  /** Own write time of a doc's source row (SearchHit.date); `d`, `t`, `s`, `m`, `c` as joined in the queries below. */
  const dateExpr = `CASE d.kind
      WHEN 'task' THEN t.updated_at
      WHEN 'handoff' THEN t.updated_at
      WHEN 'subtask' THEN s.updated_at
      WHEN 'message' THEN m.created_at
      WHEN 'comment' THEN COALESCE(c.edited_at, c.created_at)
      WHEN 'note' THEN (SELECT created_at FROM note_entries WHERE id = d.ref_id)
      WHEN 'project_notes' THEN (SELECT updated_at FROM project_notes WHERE project_id = d.ref_id)
      WHEN 'decision' THEN (SELECT updated_at FROM decisions WHERE id = d.ref_id)
      WHEN 'document' THEN (SELECT updated_at FROM task_documents WHERE id = d.ref_id)
      WHEN 'field' THEN (SELECT updated_at FROM task_field_values WHERE task_id = d.task_id AND field_id || ':' || task_id = d.ref_id)
    END`;

  const columns = `d.kind AS kind, d.ref_id AS id, d.project_id AS projectId, p.name AS projectName, d.task_id AS taskId,
      t.title AS taskTitle, tp.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      CASE WHEN d.kind = 'message' THEN m.from_name WHEN d.kind = 'comment' THEN COALESCE(c.agent_name, c.user_name) END AS fromName, ${dateExpr} AS date`;

  const joins = `
    JOIN projects p ON p.id = d.project_id
    LEFT JOIN tasks t ON t.id = d.task_id
    LEFT JOIN projects tp ON tp.id = t.project_id
    LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
    LEFT JOIN messages m ON d.kind = 'message' AND m.id = d.ref_id
    LEFT JOIN task_comments c ON d.kind = 'comment' AND c.id = d.ref_id`;

  /** Deletion, project, visibility and kind filters shared by the FTS and the KNN queries. */
  const filters = `
      AND (d.task_id IS NULL OR t.deleted_at IS NULL)
      AND (s.id IS NULL OR s.deleted_at IS NULL)
      AND NOT (d.kind = 'document' AND EXISTS (
        SELECT 1 FROM task_documents td JOIN subtasks ds ON ds.id = td.subtask_id
        WHERE td.id = d.ref_id AND ds.deleted_at IS NOT NULL))
      AND (:projectId IS NULL OR d.project_id = :projectId)
      AND (:visible IS NULL OR d.project_id IN (SELECT value FROM json_each(:visible)))
      AND (:kinds IS NULL OR d.kind IN (SELECT value FROM json_each(:kinds)))`;

  const select = `
    SELECT ${columns},
      highlight(search_index, 0, :start, :end) AS title,
      snippet(search_index, 1, :start, :end, '…', ${SNIPPET_TOKENS}) AS snippet
    FROM search_index
    JOIN search_docs d ON d.id = search_index.rowid ${joins}
    WHERE search_index MATCH :match ${filters}
    ORDER BY bm25(search_index, ${TITLE_WEIGHT}, ${BODY_WEIGHT})
    LIMIT :limit`;

  /** The docs named by `:pairs` (JSON `[[kind, refId], ...]`) that pass the filters; body raw (plain snippet later). */
  const byDocs = `
    SELECT ${columns}, d.title AS title, d.body AS snippet
    FROM search_docs d ${joins}
    WHERE (d.kind, d.ref_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(:pairs)) ${filters}`;

  const knn = 'SELECT doc_id AS docId, distance FROM search_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance';
  /**
   * The KNN restricted to the doc ids in the JSON array `?` (sqlite-vec applies a `doc_id IN` constraint before
   * picking the k nearest, so the result is the k nearest docs of that set, whatever lies outside it).
   */
  const knnWithin = `SELECT doc_id AS docId, distance FROM search_vec
    WHERE embedding MATCH ? AND k = ? AND doc_id IN (SELECT value FROM json_each(?)) ORDER BY distance`;
  /** The `search_vec` keys (`kind:ref_id`) of the docs that pass the filters (the same rules as the FTS query). */
  const filteredDocIds = `
    SELECT d.kind || ':' || d.ref_id
    FROM search_docs d
    JOIN projects p ON p.id = d.project_id
    LEFT JOIN tasks t ON t.id = d.task_id
    LEFT JOIN subtasks s ON d.kind = 'subtask' AND s.id = d.ref_id
    WHERE 1 ${filters}`;
  /** One doc's query similarity; a point lookup per doc (vec0 scans the whole table for an `IN` list). */
  const cosineOf = 'SELECT 1 - vec_distance_cosine(embedding, ?) FROM search_vec WHERE doc_id = ?';
  /** Which of the docs named by `:pairs` match every word (`:match` is the AND query). */
  const allWords = `
    SELECT d.kind AS kind, d.ref_id AS id
    FROM search_index JOIN search_docs d ON d.id = search_index.rowid
    WHERE search_index MATCH :match AND (d.kind, d.ref_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(:pairs))`;

  const exactTask = `
    SELECT 'task' AS kind, t.id AS id, t.project_id AS projectId, p.name AS projectName, t.id AS taskId,
      t.title AS taskTitle, p.key || '-' || t.number AS taskKey, t.status AS taskStatus, t.archived_at AS archivedAt,
      t.title AS title, '' AS snippet, NULL AS fromName, t.updated_at AS date
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.deleted_at IS NULL AND (:projectId IS NULL OR t.project_id = :projectId)
      AND (:visible IS NULL OR t.project_id IN (SELECT value FROM json_each(:visible)))`;
  const byId = `${exactTask} AND t.id = :id`;
  const byKey = `${exactTask} AND p.key = :key COLLATE NOCASE AND t.number = :number`;

  const filterParams = ({ projectId, kinds }: SearchQuery, visible: VisibleProjects) => ({
    projectId: projectId ?? null,
    visible: visible === '*' ? null : JSON.stringify([...visible]),
    kinds: kinds?.length ? JSON.stringify(kinds) : null,
  });

  /** The task named by its key (`AWM-12`) or id; none when `kinds` leaves tasks out. */
  function exactHits(query: SearchQuery, visible: VisibleProjects): HitRow[] {
    if (query.kinds?.length && !query.kinds.includes('task')) return [];
    const { projectId, visible: vis } = filterParams(query, visible);
    const idMatch = ID_RE.exec(query.q);
    const keyMatch = taskKeyOf(query.q);
    return [
      ...(keyMatch
        ? (sqlite
            .prepare(byKey)
            .all({ key: keyMatch.projectKey, number: keyMatch.number, projectId, visible: vis }) as HitRow[])
        : []),
      ...(idMatch ? (sqlite.prepare(byId).all({ id: idMatch[1], projectId, visible: vis }) as HitRow[]) : []),
    ];
  }

  function ftsRows(query: SearchQuery, visible: VisibleProjects, match: string | null, limit: number): HitRow[] {
    if (!match) return [];
    const params = { ...filterParams(query, visible), start: SEARCH_MARK_START, end: SEARCH_MARK_END, limit, match };
    return sqlite.prepare(select).all(params) as HitRow[];
  }

  const alertRows = sqlite.prepare(`
    SELECT t.id AS id, t.status AS status, t.due_date AS dueDate,
      a.id AS agentId, a.name AS agentName, a.last_seen_at AS lastSeenAt, a.stale_at AS staleAt,
      (SELECT count(*) FROM questions q WHERE q.task_id = t.id AND q.status = 'open') AS openQuestions
    FROM tasks t LEFT JOIN agents a ON a.id = t.assigned_agent_id
    WHERE t.id IN (SELECT value FROM json_each(?))`);

  /** Adds the task alert data (open questions, orphaned, due date, assignee) to every hit that has a task. Pure read. */
  function withAlerts(hits: SearchHit[]): SearchHit[] {
    const ids = [...new Set(hits.flatMap((h) => (h.taskId ? [h.taskId] : [])))];
    if (!ids.length) return hits;
    const rows = new Map((alertRows.all(JSON.stringify(ids)) as AlertRow[]).map((r) => [r.id, r] as const));
    return hits.map((h) => {
      const r = h.taskId ? rows.get(h.taskId) : undefined;
      if (!r) return h;
      const assignedAgent = r.agentId
        ? { id: r.agentId, name: r.agentName ?? '', lastSeenAt: r.lastSeenAt ?? '', staleAt: r.staleAt }
        : null;
      return {
        ...h,
        openQuestions: r.openQuestions,
        orphaned: isTaskOrphaned({ status: r.status, assignedAgent }),
        dueDate: r.dueDate,
        assignedAgent,
      };
    });
  }

  /** The exact task hit first, its own hit (if any) not repeated. */
  const withExact = (exact: HitRow[], rest: SearchHit[], limit: number): SearchHit[] =>
    withAlerts(
      [...exact.map(toHit), ...rest.filter((h) => !exact.some((e) => h.kind === 'task' && h.id === e.id))].slice(
        0,
        limit,
      ),
    );

  /**
   * Full-text search (`mode` is ignored: always `fts`). `visible`: the projects the caller sees (CONTRACT "Project
   * access"); filtered in SQL so `limit` counts visible hits. Every word must match (AND), unless `opts.anyWord`
   * (any word matches, bm25 ranks docs with more of them first; used by `related`, never by the REST `fts` mode).
   */
  function search(query: SearchQuery, visible: VisibleProjects = '*', opts: { anyWord?: boolean } = {}): SearchResult {
    return sqlite.transaction(() => {
      const exact = exactHits(query, visible);
      const found = ftsRows(query, visible, ftsQuery(query.q, opts.anyWord ? 'OR' : 'AND'), query.limit).map(toHit);
      return { query: query.q, mode: 'fts' as const, results: withExact(exact, found, query.limit) };
    })();
  }

  /** The query vector, or null (no embedder, vec unavailable, embedder failed / threw, wrong dimension). */
  async function queryVector(q: string): Promise<Float32Array | null> {
    if (!deps.embedQuery || !vecAvailable(sqlite)) return null;
    try {
      const v = await deps.embedQuery(q);
      return v && v.length > 0 && v.length === vecDims(sqlite) ? v : null;
    } catch {
      return null;
    }
  }

  type Near = { docId: string; distance: number };

  /**
   * The {@link HYBRID_CANDIDATES} nearest docs to `qvec` that pass the filters `f`, in distance order (unfiltered: the
   * nearest of the whole table, deletion is checked later). With a filter the result is exact whatever lies outside it:
   * a small filtered set ({@link HYBRID_PREFILTER_MAX}) runs inside the KNN; a larger one first takes the nearest
   * {@link HYBRID_FILTERED_CANDIDATES} of the table and runs inside the KNN only when too few of them pass.
   */
  function nearestDocs(qvec: Buffer, f: ReturnType<typeof filterParams>): Near[] {
    if (f.projectId === null && f.visible === null && f.kinds === null) {
      return sqlite.prepare(knn).all(qvec, HYBRID_CANDIDATES) as Near[];
    }
    const allowed = sqlite.prepare(filteredDocIds).pluck().all(f) as string[];
    if (!allowed.length) return [];
    if (allowed.length > (deps.prefilterMax ?? HYBRID_PREFILTER_MAX)) {
      const wide = sqlite.prepare(knn).all(qvec, HYBRID_FILTERED_CANDIDATES) as Near[];
      const pass = new Set(allowed);
      const kept = wide.filter((r) => pass.has(r.docId));
      // Enough of the table's nearest pass (or that was the whole table): they are the filter's nearest too.
      const exhausted = wide.length < HYBRID_FILTERED_CANDIDATES;
      if (kept.length >= HYBRID_CANDIDATES || exhausted) return kept.slice(0, HYBRID_CANDIDATES);
    }
    return sqlite.prepare(knnWithin).all(qvec, HYBRID_CANDIDATES, JSON.stringify(allowed)) as Near[];
  }

  /**
   * Hybrid search: bm25 candidates (any of the words) and the nearest docs in `search_vec` ({@link HYBRID_CANDIDATES}
   * each, the same filters; with a project, visibility or kinds filter the KNN returns the nearest docs inside the
   * filter however many closer ones lie outside it, see {@link nearestDocs}), fused with Reciprocal Rank Fusion
   * (k = {@link RRF_K}) times the {@link KIND_WEIGHTS} of the hit's kind; the exact key / id task hit stays first.
   * Semantic gate: a candidate whose query cosine is below {@link SEMANTIC_NEAR_RATIO} times the best candidate's is
   * "far" and its score is multiplied by {@link SEMANTIC_FAR_WEIGHT}, so a doc that only shares a common word with the
   * query no longer outranks the docs that mean the same (only the far tail: near-ratio noise is not separable by
   * cosine); a doc that holds every word of the query (any doc for a one-word query) or has no vector yet is never far.
   * Length bias: a hit found only by the vectors whose title + body is shorter than {@link SHORT_KNN_ONLY_CHARS} is
   * multiplied by {@link SHORT_KNN_ONLY_WEIGHT} (bge-m3 rates short texts close to anything), on top of the far factor.
   * Each hit with a vector carries its query `cosine`. A hit found only by the vectors gets its plain title and the
   * start of its body as the snippet.
   * Falls back to {@link search} (`mode: 'fts'`) when there is no query vector or the vector query fails; never throws
   * because of sqlite-vec or the embedder. `opts.anyWordFallback`: that fallback ORs the words (`search` with
   * `anyWord`) instead of ANDing them, for long free-text queries such as `related`.
   */
  async function searchHybrid(
    query: SearchQuery,
    visible: VisibleProjects = '*',
    opts: { anyWordFallback?: boolean } = {},
  ): Promise<SearchResult> {
    const fallback = { anyWord: opts.anyWordFallback === true };
    const vector = await queryVector(query.q);
    if (!vector) return search(query, visible, fallback);
    let fused: { exact: HitRow[]; hits: SearchHit[] };
    try {
      fused = sqlite.transaction(() => {
        const exact = exactHits(query, visible);
        const orMatch = ftsQuery(query.q, 'OR');
        const fts = ftsRows(query, visible, orMatch, HYBRID_CANDIDATES);
        const f = filterParams(query, visible);
        const qvec = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
        const nearest = nearestDocs(qvec, f);
        const near = nearest.map((r) => r.docId);
        const pairs = near.map(splitDocId).filter((p): p is [string, string] => p !== null);
        const rows = pairs.length
          ? (sqlite.prepare(byDocs).all({ ...f, pairs: JSON.stringify(pairs) }) as HitRow[])
          : [];
        const rowByKey = new Map(rows.map((r) => [docKey(r), r]));
        // KNN ranks count only the docs that passed the filters, in distance order.
        const knnRows = near
          .map((id) => rowByKey.get(id))
          .filter((r): r is HitRow => r !== undefined)
          .slice(0, HYBRID_CANDIDATES);

        // Query similarity of every candidate (absent: the doc has no vector yet, so it is never "far").
        const cosine = new Map(nearest.map((r) => [r.docId, 1 - r.distance]));
        const lookup = sqlite.prepare(cosineOf).pluck();
        for (const row of fts) {
          const key = docKey(row);
          if (cosine.has(key)) continue;
          const c = lookup.get(qvec, key);
          if (typeof c === 'number') cosine.set(key, c);
        }
        const candidates = [...fts, ...knnRows].map(docKey);
        const best = Math.max(...candidates.map((key) => cosine.get(key) ?? -Infinity));
        // Docs holding every word are lexical answers: never far. One word: every bm25 candidate holds it.
        const andMatch = ftsQuery(query.q, 'AND');
        const allWordRows: Ref[] =
          andMatch === orMatch || !fts.length
            ? fts
            : (sqlite
                .prepare(allWords)
                .all({ match: andMatch, pairs: JSON.stringify(fts.map((r) => [r.kind, r.id])) }) as Ref[]);
        const lexical = new Set(allWordRows.map(docKey));
        const isFar = (key: string) => {
          const c = cosine.get(key);
          return best > 0 && c !== undefined && c < SEMANTIC_NEAR_RATIO * best && !lexical.has(key);
        };

        const scored = new Map<string, { row: HitRow; plain: boolean; rrf: number; order: number }>();
        const add = (list: HitRow[], plain: boolean) =>
          list.forEach((row, i) => {
            const key = docKey(row);
            const cur = scored.get(key);
            if (cur) cur.rrf += 1 / (RRF_K + i + 1);
            else scored.set(key, { row, plain, rrf: 1 / (RRF_K + i + 1), order: scored.size });
          });
        add(fts, false); // FTS first: a doc found by both keeps its highlighted title and snippet
        add(knnRows, true);
        // KNN-only (`plain`: not a bm25 candidate) rows still hold the raw title and the full body here.
        const shortKnnOnly = (e: { row: HitRow; plain: boolean }) =>
          e.plain && e.row.title.trim().length + e.row.snippet.trim().length < SHORT_KNN_ONLY_CHARS;
        const hits = [...scored.values()]
          .map((e) => ({
            ...e,
            score:
              e.rrf *
              (KIND_WEIGHTS[e.row.kind] ?? 0.5) *
              (isFar(docKey(e.row)) ? SEMANTIC_FAR_WEIGHT : 1) *
              (shortKnnOnly(e) ? SHORT_KNN_ONLY_WEIGHT : 1),
          }))
          .sort((a, b) => b.score - a.score || a.order - b.order)
          .map(({ row, plain, score }): SearchHit => {
            const c = cosine.get(docKey(row));
            return {
              ...(plain ? { ...toHit({ ...row, snippet: '' }), snippet: plainSnippet(row.snippet) } : toHit(row)),
              score,
              ...(c !== undefined ? { cosine: c } : {}),
            };
          });
        return { exact, hits };
      })();
    } catch {
      return search(query, visible, fallback);
    }
    return { query: query.q, mode: 'hybrid', results: withExact(fused.exact, fused.hits, query.limit) };
  }

  return { search, searchHybrid };
}
