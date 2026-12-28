import { dumpPg } from './pg.js';

const SKIP_TABLE = /^(_migrations|__drizzle|search_|leases$|.*_fts|.*_vec|vec_|embeddings?$|server_events$)/;

/** All rows of the database, `{table: rows[]}` (rows in insertion order), or of the named tables only. */
export function dumpDb(database: string, tables?: string[]): Record<string, unknown[]> {
  const all = dumpPg(database, (n) => !SKIP_TABLE.test(n) && (!tables || tables.includes(n)));
  if (!tables) return all;
  return Object.fromEntries(tables.map((t) => [t, all[t] ?? []]));
}
