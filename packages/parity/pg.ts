import { execFileSync } from 'node:child_process';

// The server under test runs on PostgreSQL: every target gets its own database on the server of AWM_TEST_DATABASE_URL
// (`scripts/parity.mjs` and `pnpm e2e` start a throwaway one with `scripts/pg-test.mjs`) and drops it on dispose.
function server(): string {
  const url = process.env.AWM_TEST_DATABASE_URL;
  if (!url) throw new Error('AWM_TEST_DATABASE_URL is not set; run through `pnpm parity` / `pnpm e2e`');
  return url;
}

export function pgUrl(database: string): string {
  const url = new URL(server());
  url.pathname = `/${database}`;
  return url.href;
}

/**
 * A PostgreSQL client tool on one database: inside pg-test.mjs's container (trusted local socket, nothing needed on
 * the host), else from PATH against AWM_TEST_DATABASE_URL.
 */
export function pgTool(
  tool: 'psql' | 'pg_restore' | 'pg_dump',
  database: string,
  args: string[],
  input?: string | Buffer,
) {
  const container = process.env.AWM_TEST_PG_CONTAINER;
  const [cmd, ...pre] = container
    ? ['docker', 'exec', '-i', container, tool, '-U', 'postgres', '-d', database]
    : [tool, '-d', pgUrl(database)];
  return execFileSync(cmd as string, [...pre, ...args], { input: input ?? '', maxBuffer: 1 << 30 });
}

/** Runs SQL, returns the unaligned tuples-only output. */
export const psql = (database: string, sql: string): string =>
  pgTool('psql', database, ['-qXAt', '-v', 'ON_ERROR_STOP=1'], sql).toString();

export function createPgDatabase(database: string): void {
  psql('postgres', `CREATE DATABASE "${database}"`);
}

export function dropPgDatabase(database: string): void {
  psql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
}

/**
 * Tables without a `rowid` column keep no insertion order on PostgreSQL: a trigger notes it per primary key, outside
 * the `public` schema. Call on the migrated database, before the first request.
 */
export function trackInsertOrder(database: string): void {
  psql(
    database,
    `
CREATE SCHEMA parity;
CREATE TABLE parity.inserted (n bigserial, tbl text, pk jsonb);
CREATE FUNCTION parity.note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  INSERT INTO parity.inserted (tbl, pk)
    SELECT TG_TABLE_NAME, jsonb_agg(to_jsonb(NEW) -> k ORDER BY i) FROM unnest(TG_ARGV) WITH ORDINALITY a(k, i);
  RETURN NULL;
END $$;
DO $$ DECLARE t record; BEGIN
  FOR t IN
    SELECT c.oid::regclass AS tbl, (
      SELECT string_agg(quote_literal(a.attname), ',' ORDER BY k.i)
      FROM pg_index x, unnest(x.indkey::int2[]) WITH ORDINALITY k(num, i)
      JOIN pg_attribute a ON a.attnum = k.num WHERE x.indrelid = c.oid AND x.indisprimary AND a.attrelid = c.oid
    ) AS pk
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'rowid')
  LOOP
    EXECUTE format('CREATE TRIGGER parity_note AFTER INSERT ON %s FOR EACH ROW EXECUTE FUNCTION parity.note(%s)',
      t.tbl, t.pk);
  END LOOP;
END $$;`,
  );
}

interface Column {
  tbl: string;
  col: string;
  type: string;
  /** Position in the primary key, null outside it. */
  pk: number | null;
}

/**
 * The rows in the shape of the golden files (first recorded on SQLite): insertion order, booleans as 0/1, JSON as
 * compact text, no `rowid`.
 */
export function dumpPg(database: string, wanted: (table: string) => boolean): Record<string, unknown[]> {
  const columns = (
    JSON.parse(
      psql(
        database,
        `SELECT json_agg(json_build_object('tbl', c.relname, 'col', a.attname, 'type', a.atttypid::regtype,
           'pk', array_position(x.indkey::int2[], a.attnum)) ORDER BY c.relname COLLATE "C", a.attnum)
         FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
         LEFT JOIN pg_index x ON x.indrelid = c.oid AND x.indisprimary
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'`,
      ),
    ) as Column[]
  ).filter((c) => wanted(c.tbl));
  const tables = [...new Set(columns.map((c) => c.tbl))];
  if (tables.length === 0) return {};
  const isJson = (c: Column) => c.type === 'json' || c.type === 'jsonb';
  const select = (t: string): string => {
    const cols = columns.filter((c) => c.tbl === t);
    const list = cols
      .filter((c) => c.col !== 'rowid')
      .map((c) => `t."${c.col}"${c.type === 'boolean' ? '::int' : isJson(c) ? '::text' : ''} AS "${c.col}"`);
    const pk = cols.filter((c) => c.pk !== null).sort((a, b) => (a.pk as number) - (b.pk as number));
    const order = cols.some((c) => c.col === 'rowid')
      ? 't.rowid'
      : `(SELECT max(n) FROM parity.inserted WHERE tbl = '${t}'
          AND pk = jsonb_build_array(${pk.map((c) => `t."${c.col}"`).join(', ')}))`;
    return `SELECT json_build_object('t', '${t}', 'rows', coalesce(json_agg(row_to_json(r)), '[]'))
      FROM (SELECT ${list.join(', ')} FROM "${t}" t ORDER BY ${order} NULLS FIRST) r;`;
  };
  const json = new Set(columns.filter(isJson).map((c) => `${c.tbl}.${c.col}`));
  return Object.fromEntries(
    psql(database, tables.map(select).join('\n'))
      .trim()
      .split('\n')
      .map((line) => {
        const { t, rows } = JSON.parse(line) as { t: string; rows: Record<string, unknown>[] };
        for (const r of rows)
          for (const k of Object.keys(r))
            if (json.has(`${t}.${k}`) && r[k] !== null) r[k] = JSON.stringify(JSON.parse(r[k] as string));
        return [t, rows];
      }),
  );
}

/**
 * Removes what may differ from the golden files (many were recorded on SQLite): `jsonb` does not keep the key order
 * of an object, which shows
 * in JSON carried as text (MCP results, JSON columns), and the health answer has the `pool` of the PostgreSQL server.
 * Array order and every value still count.
 */
export function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const health = 'pool' in o && 'protocolVersion' in o;
    return Object.fromEntries(
      Object.keys(o)
        .filter((k) => !(health && k === 'pool'))
        .sort()
        .map((k) => [k, comparable(o[k])]),
    );
  }
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      // The normaliser leaves a bare <volatile> in JSON text.
      return `json:${JSON.stringify(comparable(JSON.parse(value.replace(/:\s*<volatile>/g, ':"<volatile>"'))))}`;
    } catch {
      return value; // not JSON
    }
  }
  return value;
}
