import { createHash } from 'node:crypto';
import type { ServerEvent } from '@awm/shared';
import type Database from 'better-sqlite3';
import { ensureVecTable, vecDims, vecLoaded } from '../db/vec.js';
import type { ServiceContext } from './context.js';
import {
  createEmbeddingsClient,
  type EmbedConfig,
  type EmbeddingsClient,
  type EmbedMode,
  embedConfigFromEnv,
} from './embeddings-client.js';

// Embedding state over `search_docs` (CONTRACT "Search"). Every searchable doc gets a vector in `search_vec` (vec0,
// created by db/vec.ts) and a state row in `search_embeddings` (`doc_id` = `kind || ':' || ref_id`, `content_hash`).
// A doc is dirty when it has no state row or its hash differs from `contentHash(model, title, body)`. Board chatter
// and too-short docs get a state row with `model = 'skip'` (and the hash) but no vector, so they are not rescanned.
//
// Only the leader writes vectors (`runOnce`, `sweep`, `probe`, driven by embeddings-worker.ts); `embedQuery` and
// `status` work in any process (hybrid search, MCP `recall`, `/api/health`).

/** `search_embeddings.model` of a doc deliberately left without a vector (noise, too short). */
export const EMBED_SKIP_MODEL = 'skip';
/** Text sent to the model is cut to this many characters. */
export const EMBED_MAX_CHARS = 8000;
/** Docs whose trimmed text (title + body) is shorter than this are not embedded. */
export const EMBED_MIN_CHARS = 24;

/**
 * Board / system chatter in `message` docs, tested against the start of the trimmed text (first 160 characters):
 * merge / deploy / release announcements and merge-lock bookkeeping. Such messages are recorded as skipped.
 */
export const NOISE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^(re)?deploy(ing|ed)\b/i,
  /^merg(ed|ing)\b/i,
  /^releas(ed|ing)\b/i,
  /^(holding|taking|took|releasing|released|waiting (for|on)|queued (for|on))\b.{0,40}\block\b/i,
  /^(migration )?ledger\b/i,
  /^collision watch\b/i,
  /\bawm-merge-deploy\.lock\b/i,
  /^.{0,80}\bmerged( and | \+ |, )deployed\b/i,
  /^.{0,80}\bmerged\b.{0,30}\band deployed\b/i,
];

/** Automatic test-result notes of the AWM plugin (`tests: 3 passed, 0 failed ...`): never embedded. */
export const NOISE_NOTE_PATTERNS: readonly RegExp[] = [/^tests: \d+ passed, \d+ failed\b/i];

/** True when a doc of this kind is board chatter that must not be embedded. */
export function isNoiseDoc(kind: string, text: string): boolean {
  const patterns = kind === 'message' ? NOISE_MESSAGE_PATTERNS : kind === 'note' ? NOISE_NOTE_PATTERNS : null;
  if (!patterns) return false;
  const head = text.trim().slice(0, 160);
  return patterns.some((re) => re.test(head));
}

/** sha256 hex of `model \n title \n body`: the state hash of one doc. */
export function contentHash(model: string, title: string, body: string): string {
  return createHash('sha256').update(`${model}\n${title}\n${body}`).digest('hex');
}

/** The text embedded for one doc: title and body joined, trimmed, cut to {@link EMBED_MAX_CHARS}. */
export function embedText(title: string, body: string): string {
  return [title.trim(), body.trim()].filter(Boolean).join('\n').slice(0, EMBED_MAX_CHARS);
}

export interface EmbeddingsStatus {
  /** Mode is not `off` and sqlite-vec is loaded in this process. */
  enabled: boolean;
  mode: EmbedMode;
  model: string;
  /** Dimension of the `search_vec` table, null when vector search is unavailable. */
  dims: number | null;
  /**
   * Vector search is usable: enabled, `search_vec` present, at least one vector stored, and the model has not failed
   * on the last call made by this process.
   */
  ready: boolean;
  /** Docs without a state row (plus docs known dirty by hash in this process); cached a few seconds. */
  pending: number;
  /** Docs with a stored vector; cached a few seconds. */
  embedded: number;
  lastError: string | null;
}

export interface EmbeddingsServiceDeps {
  /** Client (default: `createEmbeddingsClient(cfg)`). */
  client?: EmbeddingsClient;
  /** Clock in ms (default `Date.now`). */
  now?: () => number;
  /** How long `status()` counts are cached (default 3 s). */
  statusCacheMs?: number;
  /** After a failed `embedQuery`, further calls return null for this long without calling the model (default 30 s). */
  queryCooldownMs?: number;
  /** Rows per chunk of the full sweep (default 500). */
  sweepChunk?: number;
}

interface DocRow {
  id: number;
  kind: string;
  refId: string;
  title: string;
  body: string;
  hash: string | null;
}

export type EmbeddingsService = ReturnType<typeof createEmbeddingsService>;

/** Event types after which docs may have changed (the worker passes these to `markDirty`). */
export const EMBED_EVENT_TYPES: ReadonlySet<ServerEvent['type']> = new Set([
  'task.changed',
  'subtask.changed',
  'message.changed',
  'decision.changed',
  'project.changed',
  'field.changed',
]);

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const toBlob = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export function createEmbeddingsService(
  ctx: ServiceContext,
  cfg: EmbedConfig = embedConfigFromEnv(),
  deps: EmbeddingsServiceDeps = {},
) {
  const sqlite = ctx.db.$client;
  const client = deps.client ?? createEmbeddingsClient(cfg);
  const model = client.model;
  const now = deps.now ?? Date.now;
  const statusCacheMs = deps.statusCacheMs ?? 3000;
  const queryCooldownMs = deps.queryCooldownMs ?? 30_000;
  const sweepChunk = deps.sweepChunk ?? 500;

  /** null = not known in this process yet. */
  let llmUp: boolean | null = null;
  let lastError: string | null = null;
  let queryBlockedUntil = 0;
  // embedQuery calls of one tick, flushed together as one embed request.
  const queryQueue: { text: string; resolve: (v: Float32Array | null) => void }[] = [];

  async function flushQueries(): Promise<void> {
    const batch = queryQueue.splice(0);
    try {
      const vectors = await client.embed(batch.map((q) => q.text));
      markUp();
      let dims = vecDims(sqlite);
      let rechecked = false;
      batch.forEach((q, i) => {
        const v = vectors[i];
        if (!v) return q.resolve(null);
        // The leader may have rebuilt search_vec with the model's dimension since this connection cached it:
        // re-read the real table once per batch (never recreating it here).
        if (v.length !== dims && !rechecked) {
          rechecked = true;
          if (ensureVecTable(sqlite, v.length, { recreate: false })) dims = vecDims(sqlite);
        }
        if (v.length !== dims) {
          lastError = `query embedding has ${v.length} dimensions, search_vec has ${dims}`;
          return q.resolve(null);
        }
        q.resolve(v);
      });
    } catch (err) {
      markDown(err);
      queryBlockedUntil = now() + queryCooldownMs;
      for (const q of batch) q.resolve(null);
    }
  }
  /** doc_ids known dirty by hash (bus candidates, sweep), embedded before the missing rows. */
  const dirty = new Set<string>();
  /** Scopes from bus events, resolved into `dirty` on the next `runOnce`. */
  const scopes: Array<Pick<ServerEvent, 'type' | 'projectId' | 'taskId'>> = [];
  let counts: { at: number; missing: number; embedded: number } | null = null;

  const enabled = () => cfg.enabled !== 'off' && vecLoaded(sqlite);

  const docSelect = `
    SELECT d.id AS id, d.kind AS kind, d.ref_id AS refId, d.title AS title, d.body AS body, e.content_hash AS hash
    FROM search_docs d LEFT JOIN search_embeddings e ON e.doc_id = d.kind || ':' || d.ref_id`;
  // Prepared on first use: the migration that drops `search_embeddings` (AWM-783) leaves a database without the table,
  // and a disabled service must still start on it.
  const lazy = (sql: string, pluck = false) => {
    let st: Database.Statement<unknown[]> | undefined;
    const get = () => {
      st ??= pluck ? sqlite.prepare(sql).pluck() : sqlite.prepare(sql);
      return st;
    };
    return {
      get: (...a: unknown[]) => get().get(...a),
      all: (...a: unknown[]) => get().all(...a),
      run: (...a: unknown[]) => get().run(...a),
    };
  };
  const missingStmt = lazy(`${docSelect} WHERE e.doc_id IS NULL ORDER BY d.id DESC LIMIT ?`);
  const byDocIdStmt = lazy(`${docSelect} WHERE d.kind = ? AND d.ref_id = ?`);
  const byTaskStmt = lazy(`${docSelect} WHERE d.task_id = ?`);
  const byKindProjectStmt = lazy(`${docSelect} WHERE d.kind = ? AND d.project_id = ?`);
  const projectNotesStmt = lazy(`${docSelect} WHERE d.kind = 'project_notes' AND d.ref_id = ?`);
  const chunkStmt = lazy(`${docSelect} WHERE d.id > ? ORDER BY d.id LIMIT ?`);
  const missingCountStmt = lazy(
    "SELECT count(*) FROM search_docs d LEFT JOIN search_embeddings e ON e.doc_id = d.kind || ':' || d.ref_id WHERE e.doc_id IS NULL",
    true,
  );
  const embeddedCountStmt = lazy('SELECT count(*) FROM search_embeddings WHERE model <> ?', true);
  const docExistsStmt = sqlite.prepare('SELECT 1 FROM search_docs WHERE kind = ? AND ref_id = ?').pluck();
  const docKeysStmt = sqlite.prepare("SELECT kind || ':' || ref_id FROM search_docs").pluck();
  const upsertStateStmt = lazy(`
    INSERT INTO search_embeddings (doc_id, model, content_hash, embedded_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (doc_id) DO UPDATE SET model = excluded.model, content_hash = excluded.content_hash, embedded_at = excluded.embedded_at`);

  const docId = (row: Pick<DocRow, 'kind' | 'refId'>) => `${row.kind}:${row.refId}`;
  const hashOf = (row: DocRow) => contentHash(model, row.title, row.body);
  const isDirty = (row: DocRow) => row.hash !== hashOf(row);
  const splitDocId = (id: string): [string, string] => {
    const i = id.indexOf(':');
    return [id.slice(0, i), id.slice(i + 1)];
  };

  function markUp() {
    if (llmUp !== true) counts = null;
    llmUp = true;
    lastError = null;
  }
  function markDown(err: unknown) {
    llmUp = false;
    lastError = errText(err);
  }

  /** Makes `search_vec` match the model's dimension (recreating it, and so re-embedding everything, if needed). */
  function ensureDims(dims: number): boolean {
    if (vecDims(sqlite) === dims) return true;
    const ok = ensureVecTable(sqlite, dims, { recreate: true });
    dirty.clear();
    counts = null;
    return ok && vecDims(sqlite) === dims;
  }

  function resolveScopes() {
    while (scopes.length) {
      const s = scopes.shift()!;
      let rows: DocRow[] = [];
      if (s.taskId) rows = byTaskStmt.all(s.taskId) as DocRow[];
      else if (s.type === 'decision.changed') rows = byKindProjectStmt.all('decision', s.projectId) as DocRow[];
      else if (s.type === 'project.changed') rows = projectNotesStmt.all(s.projectId) as DocRow[];
      // A field definition changed (renamed, type switched): its values on every task of the project may differ.
      else if (s.type === 'field.changed') rows = byKindProjectStmt.all('field', s.projectId) as DocRow[];
      // Messages are written once: new ones have no state row and come in through the missing-row query.
      for (const row of rows) if (row.hash !== null && isDirty(row)) dirty.add(docId(row));
    }
  }

  /** Next batch: docs known dirty by hash first, then docs without a state row (newest first). */
  function nextBatch(limit: number): DocRow[] {
    resolveScopes();
    const out: DocRow[] = [];
    const seen = new Set<string>();
    for (const id of [...dirty]) {
      if (out.length >= limit) break;
      dirty.delete(id);
      const row = byDocIdStmt.get(...splitDocId(id)) as DocRow | undefined;
      if (row && isDirty(row)) {
        out.push(row);
        seen.add(id);
      }
    }
    if (out.length < limit) {
      for (const row of missingStmt.all(limit) as DocRow[]) {
        if (out.length >= limit) break;
        if (!seen.has(docId(row))) out.push(row);
      }
    }
    return out;
  }

  /** Writes state rows (and vectors) in one transaction; a doc deleted meanwhile is left out. */
  function write(items: Array<{ row: DocRow; vector: Float32Array | null }>) {
    const at = new Date(now()).toISOString();
    sqlite
      .transaction(() => {
        // Prepared here, not once: search_vec is created at runtime and may be recreated with another dimension.
        const delVec = sqlite.prepare('DELETE FROM search_vec WHERE doc_id = ?');
        const insVec = items.some((i) => i.vector)
          ? sqlite.prepare('INSERT INTO search_vec (doc_id, embedding) VALUES (?, ?)')
          : null;
        for (const { row, vector } of items) {
          if (!docExistsStmt.get(row.kind, row.refId)) continue;
          const id = docId(row);
          delVec.run(id);
          if (vector) insVec!.run(id, toBlob(vector));
          upsertStateStmt.run(id, vector ? model : EMBED_SKIP_MODEL, hashOf(row), at);
        }
      })
      .immediate();
    counts = null;
  }

  return {
    /** The configuration this service runs with. */
    config: { mode: cfg.enabled, model, url: client.url } as const,

    status(opts: { fresh?: boolean } = {}): EmbeddingsStatus {
      const on = enabled();
      const dims = on ? vecDims(sqlite) : null;
      if (opts.fresh || !counts || now() - counts.at >= statusCacheMs) {
        try {
          counts = {
            at: now(),
            missing: missingCountStmt.get() as number,
            embedded: dims === null ? 0 : (embeddedCountStmt.get(EMBED_SKIP_MODEL) as number),
          };
        } catch {
          counts = { at: now(), missing: 0, embedded: 0 };
        }
      }
      return {
        enabled: on,
        mode: cfg.enabled,
        model,
        dims,
        ready: on && dims !== null && llmUp !== false && counts.embedded > 0,
        pending: counts.missing + dirty.size,
        embedded: counts.embedded,
        lastError,
      };
    },

    /**
     * Checks the model (one tiny embed call) and makes `search_vec` match its dimension. Returns true when the model
     * answered and vectors can be stored. Never throws.
     */
    async probe(): Promise<boolean> {
      if (!enabled()) return false;
      const r = await client.probe();
      if (!r.ok || !r.dims) {
        markDown(r.error ?? 'probe failed');
        return false;
      }
      try {
        if (!ensureDims(r.dims)) {
          markDown(`cannot create search_vec with ${r.dims} dimensions`);
          return false;
        }
      } catch (err) {
        markDown(err);
        return false;
      }
      markUp();
      return true;
    },

    /**
     * Embeds one batch of dirty docs and returns how many docs it settled (embedded or recorded as skipped); 0 when
     * nothing is dirty or embeddings are off. Throws when the model fails (state stays, the docs remain dirty). When
     * `signal` is aborted while the model answers, nothing is written and 0 is returned.
     */
    async runOnce(limit = 32, opts: { signal?: AbortSignal } = {}): Promise<number> {
      if (!enabled() || vecDims(sqlite) === null) return 0;
      const batch = nextBatch(Math.max(1, limit));
      if (batch.length === 0) return 0;
      const skipped: DocRow[] = [];
      const toEmbed: Array<{ row: DocRow; text: string }> = [];
      for (const row of batch) {
        const text = embedText(row.title, row.body);
        if (text.length < EMBED_MIN_CHARS || isNoiseDoc(row.kind, text)) skipped.push(row);
        else toEmbed.push({ row, text });
      }
      if (skipped.length) write(skipped.map((row) => ({ row, vector: null })));
      if (toEmbed.length === 0) return skipped.length;
      let vectors: Float32Array[];
      try {
        vectors = await client.embed(toEmbed.map((t) => t.text));
        if (vectors.length !== toEmbed.length)
          throw new Error(`embedding count mismatch: sent ${toEmbed.length}, got ${vectors.length}`);
      } catch (err) {
        for (const t of toEmbed) if (t.row.hash !== null) dirty.add(docId(t.row));
        markDown(err);
        throw err;
      }
      if (opts.signal?.aborted || !sqlite.open) return 0;
      markUp();
      if (!ensureDims(vectors[0]!.length))
        throw new Error(`cannot create search_vec with ${vectors[0]!.length} dimensions`);
      write(toEmbed.map((t, i) => ({ row: t.row, vector: vectors[i]! })));
      return batch.length;
    },

    /** Records that docs touched by this event may have changed (resolved on the next `runOnce`). */
    markDirty(event?: Pick<ServerEvent, 'type' | 'projectId' | 'taskId'>): void {
      counts = null;
      if (!event || !EMBED_EVENT_TYPES.has(event.type)) return;
      if (scopes.length < 1000)
        scopes.push({
          type: event.type,
          projectId: event.projectId,
          ...(event.taskId ? { taskId: event.taskId } : {}),
        });
    },

    /**
     * Full pass, in chunks that yield to the event loop: finds docs whose hash changed (written by another process,
     * which never reaches this bus) and deletes vectors whose doc is gone. Returns the counts. Never throws.
     */
    async sweep(opts: { signal?: AbortSignal } = {}): Promise<{ dirty: number; pruned: number }> {
      if (!enabled() || vecDims(sqlite) === null) return { dirty: 0, pruned: 0 };
      let found = 0;
      let pruned = 0;
      try {
        let after = 0;
        for (;;) {
          if (opts.signal?.aborted || !sqlite.open) return { dirty: found, pruned };
          const rows = chunkStmt.all(after, sweepChunk) as DocRow[];
          if (rows.length === 0) break;
          for (const row of rows) {
            if (row.hash !== null && isDirty(row) && !dirty.has(docId(row))) {
              dirty.add(docId(row));
              found++;
            }
          }
          after = rows[rows.length - 1]!.id;
          await yieldToLoop();
        }
        if (opts.signal?.aborted || !sqlite.open) return { dirty: found, pruned };
        const keys = new Set(docKeysStmt.all() as string[]);
        const orphans = (sqlite.prepare('SELECT doc_id FROM search_vec').pluck().all() as string[]).filter(
          (id) => !keys.has(id),
        );
        if (orphans.length) {
          const del = sqlite.prepare('DELETE FROM search_vec WHERE doc_id = ?');
          sqlite
            .transaction(() => {
              for (const id of orphans) del.run(id);
            })
            .immediate();
          pruned = orphans.length;
        }
      } catch (err) {
        lastError = errText(err);
      }
      if (found || pruned) counts = null;
      return { dirty: found, pruned };
    },

    /**
     * Embeds a search query with the configured model. Returns null when embeddings are off, the vector table is
     * missing or has another dimension, or the model fails (then further calls return null for a short cooldown).
     * Never throws; works in any process (leader or not). Callers (hybrid search, MCP `recall`) call it without
     * gating on `status().ready`, which stays false after a failure until a call succeeds; null = FTS only.
     * Calls made in the same tick (e.g. the per-item `related` lookups of `create_tasks`) are coalesced and sent
     * as one `client.embed` call (the client chunks by `AWM_EMBED_BATCH`); each caller gets its own vector. A
     * failing batch gives null to every queued call and starts the cooldown once.
     */
    embedQuery(text: string): Promise<Float32Array | null> {
      try {
        if (!enabled() || !text.trim()) return Promise.resolve(null);
        if (vecDims(sqlite) === null || now() < queryBlockedUntil) return Promise.resolve(null);
        return new Promise((resolve) => {
          queryQueue.push({ text: text.trim().slice(0, EMBED_MAX_CHARS), resolve });
          if (queryQueue.length === 1) setTimeout(() => void flushQueries(), 0);
        });
      } catch {
        return Promise.resolve(null);
      }
    },
  };
}
