import type BetterSqlite3 from 'better-sqlite3';
import { now } from '../util.js';
import { MIGRATIONS, type Migration } from './migrations.js';
import { loadVecToDropSearchVec } from './vec.js';

const DROP_SEARCH_VEC = '0093_drop_search_vec';

/** Applies pending migrations in id order, tracked in `_migrations`; returns ids applied by this call. */
export function runMigrations(sqlite: BetterSqlite3.Database, migrations: Migration[] = MIGRATIONS): string[] {
  sqlite.exec('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)');
  const applied = new Set(sqlite.prepare('SELECT id FROM _migrations').pluck().all() as string[]);
  // The drop of `search_vec` (vec0) needs the module, which a server with embeddings off has not loaded.
  if (!applied.has(DROP_SEARCH_VEC) && migrations.some((m) => m.id === DROP_SEARCH_VEC)) loadVecToDropSearchVec(sqlite);
  const insert = sqlite.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)');
  const isApplied = sqlite.prepare('SELECT 1 FROM _migrations WHERE id = ?').pluck();
  const ran: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (applied.has(m.id)) continue;
    // PRAGMA foreign_keys is a no-op inside a transaction, so a rebuild switches it off around it.
    const fkBefore = m.foreignKeysOff ? (sqlite.pragma('foreign_keys', { simple: true }) as number) : 0;
    if (m.foreignKeysOff) sqlite.pragma('foreign_keys = OFF');
    let didRun: boolean;
    try {
      didRun = sqlite
        .transaction(() => {
          // Re-checked under the write lock: another process sharing the file (blue/green deploy) may have applied it since.
          if (isApplied.get(m.id)) return false;
          // Only violations the migration introduced fail it (an unrelated old one must not block startup).
          const brokenBefore = m.foreignKeysOff ? (sqlite.pragma('foreign_key_check') as unknown[]).length : 0;
          sqlite.exec(m.sql);
          m.run?.(sqlite);
          if (m.foreignKeysOff) {
            const broken = sqlite.pragma('foreign_key_check') as unknown[];
            if (broken.length > brokenBefore) {
              throw new Error(
                `Migration ${m.id}: foreign_key_check found ${broken.length - brokenBefore} new violation(s)`,
              );
            }
          }
          insert.run(m.id, now());
          return true;
        })
        .immediate();
    } finally {
      if (m.foreignKeysOff && fkBefore) sqlite.pragma('foreign_keys = ON');
    }
    if (didRun) ran.push(m.id);
  }
  return ran;
}

/**
 * Ids recorded in `_migrations` that this build does not know: the DB was migrated by a newer release (rollback to an
 * older image). They are skipped; the server keeps working as long as those migrations were backward compatible
 * (CONTRACT "Migrations: expand/contract").
 */
export function unknownMigrations(sqlite: BetterSqlite3.Database, migrations: Migration[] = MIGRATIONS): string[] {
  const known = new Set(migrations.map((m) => m.id));
  const applied = sqlite.prepare('SELECT id FROM _migrations ORDER BY id').pluck().all() as string[];
  return applied.filter((id) => !known.has(id));
}
