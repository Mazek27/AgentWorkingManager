import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import Database from 'better-sqlite3';
import { dumpPg, onPg } from './pg.js';

const SKIP_TABLE = /^(sqlite_|_migrations|__drizzle|search_|leases$|.*_fts|.*_vec|vec_|embeddings?$|server_events$)/;

function isSqlite(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(15);
    readSync(fd, b, 0, 15, 0);
    return b.toString() === 'SQLite format 3';
  } finally {
    closeSync(fd);
  }
}

/**
 * All rows of the database, `{table: rows[]}` (rows in insertion order); PostgreSQL rows look like the SQLite ones (see
 * pg.ts). Any other target without a SQLite file supplies `AWM_PARITY_DB_DUMP`: a command run with the database location in `AWM_PARITY_DB` that prints the same
 * JSON on stdout. Returns null when neither is possible (the scenario then skips its database comparison).
 */
export function dumpDb(dbPath: string, tables?: string[]): Record<string, unknown[]> | null {
  const hook = process.env.AWM_PARITY_DB_DUMP?.trim();
  let all: Record<string, unknown[]>;
  if (hook) {
    const [cmd, ...args] = hook.split(/\s+/);
    all = JSON.parse(
      execFileSync(cmd as string, args, {
        env: { ...process.env, AWM_PARITY_DB: dbPath },
        maxBuffer: 1 << 28,
      }).toString(),
    );
  } else if (onPg) {
    all = dumpPg(dbPath, (n) => !SKIP_TABLE.test(n) && (!tables || tables.includes(n)));
  } else {
    if (!existsSync(dbPath) || !isSqlite(dbPath)) return null; // a PostgreSQL target keeps no file
    const db = new Database(dbPath, { readonly: true });
    try {
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]
      )
        .map((r) => r.name)
        .filter((n) => !SKIP_TABLE.test(n));
      const rows = (n: string) => {
        try {
          return db.prepare(`SELECT * FROM "${n}" ORDER BY rowid`).all();
        } catch {
          return db.prepare(`SELECT * FROM "${n}"`).all(); // WITHOUT ROWID table
        }
      };
      all = Object.fromEntries(names.filter((n) => !tables || tables.includes(n)).map((n) => [n, rows(n)]));
    } finally {
      db.close();
    }
  }
  if (!tables) return all;
  return Object.fromEntries(tables.map((t) => [t, all[t] ?? []]));
}
