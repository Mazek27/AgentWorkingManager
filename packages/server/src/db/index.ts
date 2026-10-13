import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { runMigrations } from './migrate.js';
import * as schema from './schema.js';
import { embedDims, ensureVecTable, loadVec } from './vec.js';

export { schema };

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database };

export function defaultDbPath(): string {
  return process.env.AWM_DB_PATH || join(homedir(), '.awm', 'awm.db');
}

/**
 * Opens (creating if needed) the SQLite DB and applies migrations. Defaults to AWM_DB_PATH or ~/.awm/awm.db.
 * Then loads sqlite-vec and ensures `search_vec` (fail-open: without the extension the DB works with FTS only; an
 * existing `search_vec` of another dimension is kept, the embeddings worker resizes it). See db/vec.ts.
 */
export function openDb(path: string = defaultDbPath()): { sqlite: Database.Database; db: Db } {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sqlite = new Database(path);
  sqlite.pragma('journal_mode = WAL');
  // Durable under WAL (a crash may lose only the last commits, never corrupt the file) and avoids an fsync per commit.
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  // Several processes (HTTP server + MCP stdio servers) may share one file.
  sqlite.pragma('busy_timeout = 5000');
  runMigrations(sqlite);
  if (loadVec(sqlite)) ensureVecTable(sqlite, embedDims(), { recreate: false });
  const db = drizzle(sqlite, { schema });
  return { sqlite, db };
}
