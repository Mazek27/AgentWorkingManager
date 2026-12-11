import type Database from 'better-sqlite3';
import { MIGRATIONS } from '../db/migrations.js';

/** Recreates `search_embeddings` and its trigger, which `0093_drop_search_vec` removes, for the tests of the dormant embeddings code. */
export function restoreEmbeddingTables(sqlite: Database.Database): void {
  sqlite.exec(MIGRATIONS.find((m) => m.id === '0057_search_embeddings')!.sql);
}
