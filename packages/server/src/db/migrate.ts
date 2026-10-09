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
    // PRAGMA foreign_keys is a no-op inside a transaction, so a rebuild switches it off around it.
    const fkBefore = m.foreignKeysOff ? (sqlite.pragma('foreign_keys', { simple: true }) as number) : 0;
    if (m.foreignKeysOff) sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite
        .transaction(() => {
          // Only violations the migration introduced fail it (an unrelated old one must not block startup).
          const brokenBefore = m.foreignKeysOff ? (sqlite.pragma('foreign_key_check') as unknown[]).length : 0;
          sqlite.exec(m.sql);
          m.run?.(sqlite);
          if (m.foreignKeysOff) {
            const broken = sqlite.pragma('foreign_key_check') as unknown[];
            if (broken.length > brokenBefore) {
              throw new Error(`Migration ${m.id}: foreign_key_check found ${broken.length - brokenBefore} new violation(s)`);
            }
          }
          insert.run(m.id, now());
        })
        .immediate();
    } finally {
      if (m.foreignKeysOff && fkBefore) sqlite.pragma('foreign_keys = ON');
    }
    ran.push(m.id);
  }
  return ran;
}
