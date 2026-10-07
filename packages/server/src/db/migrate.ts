import type BetterSqlite3 from 'better-sqlite3';
import { now } from '../util.js';
import { MIGRATIONS, type Migration } from './migrations.js';

/** Applies pending migrations in id order, tracked in `_migrations`; returns ids applied by this call. */
export function runMigrations(sqlite: BetterSqlite3.Database, migrations: Migration[] = MIGRATIONS): string[] {
  sqlite.exec('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY NOT NULL, applied_at TEXT NOT NULL)');
  const applied = new Set(sqlite.prepare('SELECT id FROM _migrations').pluck().all() as string[]);
  const insert = sqlite.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)');
  const ran: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.id.localeCompare(b.id))) {
    if (applied.has(m.id)) continue;
    sqlite
      .transaction(() => {
        sqlite.exec(m.sql);
        insert.run(m.id, now());
      })
      .immediate();
    ran.push(m.id);
  }
  return ran;
}
