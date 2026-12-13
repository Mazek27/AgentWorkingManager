import type Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { logger } from '../log.js';

// sqlite-vec (`vec0` virtual tables) for semantic search over `search_docs` (CONTRACT "Search").
//
// The extension is optional and fail-open: a process that cannot load it (unsupported platform, AWM_EMBED=off, an
// older image during a blue/green deploy) keeps working with FTS only. That is why `search_vec` is not created by a
// migration but here, at runtime, once the extension is loaded: a migration that needs the `vec0` module would fail
// in such a process. A DB holding `search_vec` stays fully usable without the extension (reads, writes, VACUUM,
// integrity_check and backups work); only statements on `search_vec` itself fail with "no such module: vec0", so
// nothing outside the embeddings worker / hybrid search may touch it, and no trigger may reference it.
//
// `search_vec` rows are keyed by the same `doc_id` as `search_embeddings`: `search_docs.kind || ':' || ref_id`.
// Vectors are Float32 blobs (`Buffer.from(new Float32Array(v).buffer)`); KNN:
//   SELECT doc_id, distance FROM search_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance
// (cosine distance, 0 = same direction). vec0 has no upsert: DELETE the doc_id, then INSERT.

/** Default embedding dimension (bge-m3, the default `AWM_EMBED_MODEL`). */
export const DEFAULT_EMBED_DIMS = 1024;

const loaded = new WeakSet<Database.Database>();
/** Dimension of the `search_vec` table this connection ensured (absent: not ensured). */
const tableDims = new WeakMap<Database.Database, number>();
let warned = false;

function warnOnce(msg: string): void {
  if (warned) return;
  warned = true;
  logger('embeddings').warn(msg);
}

/** True unless `AWM_EMBED` opts embeddings in (`on`, `1`, `true`); off by default (ADR-8, `search_vec` is being dropped). */
export function embedDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['on', '1', 'true'].includes((env.AWM_EMBED ?? '').trim().toLowerCase());
}

/** `AWM_EMBED_DIMS` as a positive integer, else {@link DEFAULT_EMBED_DIMS}. */
export function embedDims(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.AWM_EMBED_DIMS?.trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_EMBED_DIMS;
}

/**
 * Loads sqlite-vec into `sqlite`. Returns false (and warns once per process) when it cannot be loaded; never throws.
 * Does nothing and returns false when `AWM_EMBED` is off.
 */
export function loadVec(sqlite: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  if (loaded.has(sqlite)) return true;
  if (embedDisabled(env)) return false;
  try {
    sqliteVec.load(sqlite);
    loaded.add(sqlite);
    return true;
  } catch (err) {
    warnOnce(
      `AWM: sqlite-vec not loaded, semantic search disabled (${err instanceof Error ? err.message : String(err)})`,
    );
    return false;
  }
}

/**
 * Loads sqlite-vec into `sqlite` only so that the migration `0091_drop_search_vec` can drop an existing `search_vec`
 * (DROP on a vec0 table needs the module). Does nothing without such a table. Not recorded as {@link loadVec} does, so
 * vector search stays off for this connection. Throws when the extension cannot be loaded: the migration would fail.
 */
export function loadVecToDropSearchVec(sqlite: Database.Database): void {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'search_vec'").get()) return;
  try {
    sqliteVec.load(sqlite);
  } catch (err) {
    throw new Error(
      `Migration 0091_drop_search_vec needs sqlite-vec to drop search_vec: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** True when sqlite-vec is loaded into this connection. */
export function vecLoaded(sqlite: Database.Database): boolean {
  return loaded.has(sqlite);
}

/** Dimension of the existing `search_vec` table (parsed from its DDL), or null when there is none. */
export function searchVecDims(sqlite: Database.Database): number | null {
  const sql = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'search_vec'")
    .pluck()
    .get() as string | undefined;
  if (!sql) return null;
  const m = /float\[\s*(\d+)\s*\]/i.exec(sql);
  return m ? Number(m[1]) : null;
}

const createSql = (dims: number) =>
  `CREATE VIRTUAL TABLE IF NOT EXISTS search_vec USING vec0(doc_id TEXT PRIMARY KEY, embedding float[${dims}] distance_metric=cosine)`;

/**
 * Makes sure `search_vec` exists. Returns false (doing nothing) when sqlite-vec is not loaded into this connection.
 *
 * When the table exists with another dimension: by default (`recreate: true`, the embeddings worker once it knows the
 * model's dimension) it is dropped and recreated empty and `search_embeddings` is cleared, so every doc is embedded
 * again. With `recreate: false` (`openDb`, which only knows the configured dimension) the existing table is kept as
 * is; {@link vecDims} then reports its real dimension.
 */
export function ensureVecTable(
  sqlite: Database.Database,
  dims: number = DEFAULT_EMBED_DIMS,
  opts: { recreate?: boolean } = {},
): boolean {
  if (!loaded.has(sqlite)) return false;
  if (!Number.isInteger(dims) || dims <= 0) throw new Error(`Invalid embedding dimension: ${dims}`);
  const recreate = opts.recreate ?? true;
  try {
    const actual = sqlite
      .transaction(() => {
        const existing = searchVecDims(sqlite);
        if (existing === dims) return dims;
        if (existing !== null && !recreate) return existing;
        if (existing !== null) {
          sqlite.exec('DROP TABLE search_vec');
          sqlite.exec('DELETE FROM search_embeddings');
        }
        sqlite.exec(createSql(dims));
        return dims;
      })
      .immediate();
    tableDims.set(sqlite, actual);
    return true;
  } catch (err) {
    warnOnce(
      `AWM: cannot create search_vec, semantic search disabled (${err instanceof Error ? err.message : String(err)})`,
    );
    tableDims.delete(sqlite);
    return false;
  }
}

/** True when vector search can be used on this connection: sqlite-vec loaded and `search_vec` ensured. */
export function vecAvailable(sqlite: Database.Database): boolean {
  return loaded.has(sqlite) && tableDims.has(sqlite);
}

/** Dimension of the `search_vec` table ensured on this connection, or null when vector search is unavailable. */
export function vecDims(sqlite: Database.Database): number | null {
  return vecAvailable(sqlite) ? tableDims.get(sqlite)! : null;
}

/** Test hook: lets the next load / create failure warn again. */
export function resetVecWarning(): void {
  warned = false;
}
