import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import Database from 'better-sqlite3';
import { runMigrations } from './migrate.js';
import { MIGRATIONS, type Migration } from './migrations.js';

// Operational database maintenance: backup, restore and the periodic checkpoint / VACUUM. This is not domain
// state, so it deliberately bypasses the services layer, the activity log and the event bus (activity rows are
// project-scoped, and a restore replaces the log itself). Results go to the caller (CLI output / server log).

/** VACUUM only when at least this share of the pages is free ... */
export const VACUUM_MIN_FREE_RATIO = 0.2;
/** ... and the free pages add up to at least this many bytes. */
export const VACUUM_MIN_FREE_BYTES = 1024 * 1024;
/** Pages copied per `backup()` step: large, so a busy writer cannot starve the copy by restarting it. */
const BACKUP_PAGES_PER_STEP = 1000;
/** Timeout of the "is a server running?" probe of `restoreDb`. */
export const SERVER_PROBE_TIMEOUT_MS = 500;
/** Tables every AWM database has; a backup without them is refused. */
export const REQUIRED_TABLES = ['projects', 'agents', 'tasks', 'subtasks', 'activity', '_migrations'] as const;

export interface BackupResult {
  path: string;
  bytes: number;
  projects: number;
  tasks: number;
}

export interface BackupInfo {
  projects: number;
  tasks: number;
  /** Known migrations the backup does not have yet (applied on import). */
  pendingMigrations: string[];
}

export interface RestoreResult extends BackupInfo {
  /** Backup of the replaced database, or null when there was none. */
  safetyCopy: string | null;
}

export interface MaintenanceResult {
  ok: boolean;
  /** WAL checkpoint mode that ran: TRUNCATE, or PASSIVE when TRUNCATE was blocked by a reader / writer. */
  checkpoint?: 'TRUNCATE' | 'PASSIVE';
  /** True when TRUNCATE reported busy. */
  busy?: boolean;
  freePages?: number;
  pageCount?: number;
  pageSize?: number;
  vacuumed?: boolean;
  /** File size before / after VACUUM (only when it ran). */
  bytesBefore?: number;
  bytesAfter?: number;
  error?: string;
}

export interface VacuumThresholds {
  minFreeRatio: number;
  minFreeBytes: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYYMMDD-HHmmss` in local time (no `:`, safe in Windows file names). */
export function timestampForFile(now: Date = new Date()): string {
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/** `AWM_BACKUP_DIR`, else `<dirname(dbPath)>/backups`. */
export function backupDir(dbPath: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.AWM_BACKUP_DIR || join(dirname(dbPath), 'backups');
}

/** gzip level of compressed backups. */
const GZIP_LEVEL = 6;
const COMPRESS_OFF = new Set(['off', 'none', '0', 'false', 'no']);

/** Backups are gzip-compressed (`.db.gz`) unless `AWM_BACKUP_COMPRESS` is `off` (or `none` / `0` / `false` / `no`). */
export function backupCompress(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.AWM_BACKUP_COMPRESS?.trim().toLowerCase();
  return !raw || !COMPRESS_OFF.has(raw);
}

/** File extension of new backups: `.db.gz`, or `.db` with `AWM_BACKUP_COMPRESS=off`. */
export function backupExt(env: NodeJS.ProcessEnv = process.env): '.db' | '.db.gz' {
  return backupCompress(env) ? '.db.gz' : '.db';
}

/** A path ending in `.gz` names a gzip-compressed backup (what `backupDb` writes). */
export function isGzipPath(path: string): boolean {
  return path.toLowerCase().endsWith('.gz');
}

/**
 * True when `path` starts with the gzip magic bytes. Reading decides, not the name: a raw SQLite file named `.db.gz`
 * (written by an AWM before compression, e.g. the first deploy backup taken by the old colour) is used as it is.
 * A missing or unreadable file is false (the caller reports it).
 */
export function isGzipFile(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** `<backupDir>/awm-YYYYMMDD-HHmmss.db.gz` (`.db` with `AWM_BACKUP_COMPRESS=off`). */
export function defaultBackupPath(
  dbPath: string,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(backupDir(dbPath, env), `awm-${timestampForFile(now)}${backupExt(env)}`);
}

/** `base.db`, else `base-2.db`, `base-3.db`, ... (first one that does not exist); `.db.gz` keeps its double suffix. */
export function uniquePath(path: string): string {
  if (!existsSync(path)) return path;
  const lower = path.toLowerCase();
  const suffix = lower.endsWith('.db.gz') ? 6 : lower.endsWith('.db') ? 3 : 0;
  const dot = path.length - suffix;
  for (let i = 2; ; i++) {
    const candidate = `${path.slice(0, dot)}-${i}${path.slice(dot)}`;
    if (!existsSync(candidate)) return candidate;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function removeQuietly(path: string): void {
  for (const p of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try {
      rmSync(p, { force: true });
    } catch {
      // best effort
    }
  }
}

function count(sqlite: Database.Database, table: string): number {
  return sqlite.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number;
}

function integrityOk(sqlite: Database.Database): string | null {
  const rows = sqlite.pragma('integrity_check') as { integrity_check: string }[];
  const msgs = rows.map((r) => r.integrity_check);
  return msgs.length === 1 && msgs[0] === 'ok' ? null : msgs.slice(0, 3).join('; ');
}

/** Streams `src` through gzip into `dest` (level 6). */
export async function gzipFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createGzip({ level: GZIP_LEVEL }), createWriteStream(dest));
}

/** Streams the gzip file `src` uncompressed into `dest`. */
export async function gunzipFile(src: string, dest: string): Promise<void> {
  await pipeline(createReadStream(src), createGunzip(), createWriteStream(dest));
}

/**
 * Runs `fn` with a plain SQLite path for `file`: the file itself, or, for a gzip file (by its magic bytes, see
 * `isGzipFile`), a gunzipped temp copy in `tmpDir` (`<name>.gunzip-<pid>`, removed afterwards). A corrupt gzip
 * stream fails with a one-line reason.
 */
export async function withPlainBackup<T>(file: string, tmpDir: string, fn: (plain: string) => Promise<T>): Promise<T> {
  if (!isGzipFile(file)) return fn(file);
  mkdirSync(tmpDir, { recursive: true });
  const plain = join(tmpDir, `${basename(file).replace(/\.gz$/i, '')}.gunzip-${process.pid}`);
  removeQuietly(plain);
  try {
    try {
      await gunzipFile(file, plain);
    } catch (err) {
      throw new Error(`Cannot decompress ${file}: ${errText(err)}`);
    }
    return await fn(plain);
  } finally {
    removeQuietly(plain);
  }
}

/**
 * Consistent online snapshot of `sqlite` (any connection, read-only is enough) into `outPath`: written to
 * `<out>.tmp-<pid>` with the SQLite backup API (reads through the WAL), switched to `journal_mode=DELETE`
 * (one self-contained file), checked with `integrity_check`, then renamed into place. An `outPath` ending in `.gz`
 * is gzip-compressed (streamed into `<out>.tmp-<pid>.gz`) before the rename; `bytes` is then the compressed size.
 * Any failure removes the temp files and leaves no partial `outPath`. Refuses an existing `outPath` unless `force`.
 */
export async function backupDb(
  sqlite: Database.Database,
  outPath: string,
  opts: { force?: boolean } = {},
): Promise<BackupResult> {
  if (sqlite.memory || sqlite.name === ':memory:' || sqlite.name === '') {
    throw new Error('Cannot back up an in-memory database.');
  }
  if (existsSync(outPath) && !opts.force)
    throw new Error(`Backup file already exists: ${outPath} (use --force to overwrite)`);
  mkdirSync(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp-${process.pid}`;
  const tmpGz = `${tmp}.gz`;
  removeQuietly(tmp);
  removeQuietly(tmpGz);
  try {
    await sqlite.backup(tmp, { progress: () => BACKUP_PAGES_PER_STEP });
    const copy = new Database(tmp, { fileMustExist: true });
    let projects: number;
    let tasks: number;
    try {
      copy.pragma('journal_mode = DELETE');
      const problem = integrityOk(copy);
      if (problem) throw new Error(`Backup failed the integrity check: ${problem}`);
      projects = count(copy, 'projects');
      tasks = count(copy, 'tasks');
    } finally {
      copy.close();
    }
    if (isGzipPath(outPath)) {
      await gzipFile(tmp, tmpGz);
      renameSync(tmpGz, outPath);
      removeQuietly(tmp);
    } else {
      renameSync(tmp, outPath);
    }
    return { path: outPath, bytes: statSync(outPath).size, projects, tasks };
  } catch (err) {
    removeQuietly(tmp);
    removeQuietly(tmpGz);
    throw err;
  }
}

/**
 * Validates a backup file without changing it: a SQLite database that passes `integrity_check`, has the AWM
 * tables and only migrations this AWM knows (an unknown id means it was written by a newer AWM). Throws an
 * `Error` with a one-line reason.
 */
export function inspectBackup(file: string, migrations: Migration[] = MIGRATIONS): BackupInfo {
  if (!existsSync(file)) throw new Error(`Backup file not found: ${file}`);
  if (!statSync(file).isFile()) throw new Error(`Not a file: ${file}`);
  if (statSync(file).size === 0) throw new Error(`Not an AWM backup (empty file): ${file}`);
  let sqlite: Database.Database;
  try {
    sqlite = new Database(file, { readonly: true, fileMustExist: true });
  } catch (err) {
    throw new Error(`Cannot open ${file}: ${errText(err)}`);
  }
  try {
    let tables: Set<string>;
    try {
      tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]);
    } catch (err) {
      throw new Error(`Not a SQLite database: ${file} (${errText(err)})`);
    }
    const problem = integrityOk(sqlite);
    if (problem) throw new Error(`Backup failed the integrity check: ${problem}`);
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) throw new Error(`Not an AWM backup (missing tables: ${missing.join(', ')}): ${file}`);
    const applied = sqlite.prepare('SELECT id FROM _migrations').pluck().all() as string[];
    const known = new Set(migrations.map((m) => m.id));
    const unknown = applied.filter((id) => !known.has(id)).sort();
    if (unknown.length) {
      throw new Error(
        `The backup is from a newer AWM (unknown migrations: ${unknown.join(', ')}); upgrade AWM before importing it.`,
      );
    }
    const appliedSet = new Set(applied);
    return {
      projects: count(sqlite, 'projects'),
      tasks: count(sqlite, 'tasks'),
      pendingMigrations: [...known].filter((id) => !appliedSet.has(id)).sort(),
    };
  } finally {
    sqlite.close();
  }
}

/**
 * True when anything answers HTTP on `127.0.0.1:<port>` (any status, 401 included, counts as a running server).
 */
export async function isServerRunning(port: number, timeoutMs = SERVER_PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export interface RestoreOptions {
  /** Port of `awm serve` to probe; `null` skips the probe. Default 4000. */
  port?: number | null;
  /** Override of the probe (tests). */
  probe?: (port: number) => Promise<boolean>;
  /** Directory of the safety copy (default `backupDir(dbPath)`). */
  backupDir?: string;
  /** Known migrations (tests inject a set; default MIGRATIONS). */
  migrations?: Migration[];
  now?: Date;
  /** Environment of the safety copy's name (`AWM_BACKUP_COMPRESS`); default process.env. */
  env?: NodeJS.ProcessEnv;
}

const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * Replaces the database at `dbPath` with the backup `file` (a full replace). The live file is untouched until
 * the final rename:
 * 0. a gzip backup (magic bytes, whatever its name) is first gunzipped to a temp file next to the live DB (removed afterwards);
 * 1. `inspectBackup` (refuses non-AWM / corrupt / newer backups);
 * 2. refuses when a server answers on `port`;
 * 3. copies the backup next to the live DB (`<db>.import-<pid>`, same volume), runs pending migrations on the
 *    copy, switches it to WAL and checks it;
 * 4. writes a safety copy of the live DB (if any) to `<backupDir>/awm-pre-import-<ts>.db.gz` (`.db` with
 *    `AWM_BACKUP_COMPRESS=off`);
 * 5. removes the live `-wal` / `-shm` (a stale WAL applied to the restored file would corrupt it) and renames
 *    the copy over the live DB. A locked file (Windows) is reported as "is the server still running?".
 */
export async function restoreDb(file: string, dbPath: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  if (dbPath === ':memory:') throw new Error('Cannot import into an in-memory database.');
  if (isGzipFile(file)) return withPlainBackup(file, dirname(dbPath), (plain) => restoreDb(plain, dbPath, opts));
  const migrations = opts.migrations ?? MIGRATIONS;
  const info = inspectBackup(file, migrations);

  const port = opts.port === undefined ? 4000 : opts.port;
  if (port !== null && (await (opts.probe ?? isServerRunning)(port))) {
    throw new Error(
      `An AWM server is running on port ${port}; stop it before importing (import replaces the database file).`,
    );
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const tmp = `${dbPath}.import-${process.pid}`;
  removeQuietly(tmp);
  try {
    const src = new Database(file, { readonly: true, fileMustExist: true });
    try {
      await src.backup(tmp, { progress: () => BACKUP_PAGES_PER_STEP });
    } finally {
      src.close();
    }
    const copy = new Database(tmp, { fileMustExist: true });
    try {
      copy.pragma('foreign_keys = ON');
      try {
        runMigrations(copy, migrations);
      } catch (err) {
        throw new Error(`Migrating the backup failed: ${errText(err)}`);
      }
      copy.pragma('journal_mode = WAL');
      const problem = integrityOk(copy);
      if (problem) throw new Error(`The migrated backup failed the integrity check: ${problem}`);
    } finally {
      copy.close(); // last connection: checkpoints and removes the copy's sidecars
    }

    let safetyCopy: string | null = null;
    if (existsSync(dbPath)) {
      const target = uniquePath(
        join(opts.backupDir ?? backupDir(dbPath), `awm-pre-import-${timestampForFile(opts.now)}${backupExt(opts.env)}`),
      );
      let live: Database.Database;
      try {
        // Read-write on purpose: closing the last connection folds a leftover WAL into the file and removes it.
        live = new Database(dbPath, { fileMustExist: true });
        live.pragma('busy_timeout = 5000');
      } catch (err) {
        throw new Error(`Cannot open the current database for the safety copy: ${errText(err)}`);
      }
      try {
        safetyCopy = (await backupDb(live, target)).path;
      } catch (err) {
        throw new Error(`Cannot write the safety copy ${target}: ${errText(err)}; nothing was changed.`);
      } finally {
        live.close();
      }
    }

    try {
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) rmSync(sidecar, { force: true });
      renameSync(tmp, dbPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code && LOCKED_CODES.has(code)) {
        throw new Error(`Cannot replace ${dbPath} (${code}): the file is in use. Is the server still running?`);
      }
      throw err;
    }
    return { ...info, safetyCopy };
  } catch (err) {
    removeQuietly(tmp);
    throw err;
  }
}

/** Page statistics used by the VACUUM decision. */
export interface PageStats {
  freePages: number;
  pageCount: number;
  pageSize: number;
}

/** VACUUM is worth it when enough pages are free, both relatively and in bytes. */
export function shouldVacuum(
  stats: PageStats,
  t: VacuumThresholds = { minFreeRatio: VACUUM_MIN_FREE_RATIO, minFreeBytes: VACUUM_MIN_FREE_BYTES },
): boolean {
  if (stats.pageCount <= 0) return false;
  return stats.freePages * stats.pageSize >= t.minFreeBytes && stats.freePages / stats.pageCount >= t.minFreeRatio;
}

function fileSize(path: string): number | undefined {
  try {
    return statSync(path).size;
  } catch {
    return undefined;
  }
}

/**
 * One maintenance pass on the server's connection: `PRAGMA optimize` (first, because it may write), then
 * `wal_checkpoint(TRUNCATE)` (PASSIVE when blocked) and `VACUUM` when `shouldVacuum`. Never throws; failures come back as `{ok: false, error}`.
 */
export function runMaintenance(
  sqlite: Database.Database,
  opts: { thresholds?: Partial<VacuumThresholds> } = {},
): MaintenanceResult {
  const thresholds: VacuumThresholds = {
    minFreeRatio: opts.thresholds?.minFreeRatio ?? VACUUM_MIN_FREE_RATIO,
    minFreeBytes: opts.thresholds?.minFreeBytes ?? VACUUM_MIN_FREE_BYTES,
  };
  const result: MaintenanceResult = { ok: false };
  try {
    // optimize first: it may write (ANALYZE), and the checkpoint below should leave an empty WAL behind.
    sqlite.pragma('optimize');
    const [cp] = sqlite.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
    result.checkpoint = 'TRUNCATE';
    if (cp?.busy) {
      result.busy = true;
      sqlite.pragma('wal_checkpoint(PASSIVE)');
      result.checkpoint = 'PASSIVE';
    }
    const stats: PageStats = {
      freePages: sqlite.pragma('freelist_count', { simple: true }) as number,
      pageCount: sqlite.pragma('page_count', { simple: true }) as number,
      pageSize: sqlite.pragma('page_size', { simple: true }) as number,
    };
    Object.assign(result, stats);
    result.vacuumed = false;
    if (shouldVacuum(stats, thresholds)) {
      const before = fileSize(sqlite.name);
      sqlite.exec('VACUUM');
      // VACUUM in WAL mode writes through the WAL; fold it back so the file actually shrinks.
      sqlite.pragma('wal_checkpoint(TRUNCATE)');
      result.vacuumed = true;
      const after = fileSize(sqlite.name);
      if (before !== undefined) result.bytesBefore = before;
      if (after !== undefined) result.bytesAfter = after;
    }
    result.ok = true;
  } catch (err) {
    result.ok = false;
    result.error = errText(err);
  }
  return result;
}

/** One log line for a maintenance pass. */
export function maintenanceSummary(r: MaintenanceResult): string {
  if (!r.ok) return `maintenance failed: ${r.error ?? 'unknown error'}`;
  const parts = ['optimize', `checkpoint ${r.checkpoint}${r.busy ? ' (TRUNCATE was busy)' : ''}`];
  if (r.vacuumed) {
    const mb = (n?: number) => (n === undefined ? '?' : `${(n / 1024 / 1024).toFixed(1)} MB`);
    parts.push(`vacuum ${mb(r.bytesBefore)} -> ${mb(r.bytesAfter)}`);
  } else {
    parts.push(`no vacuum (${r.freePages ?? 0}/${r.pageCount ?? 0} pages free)`);
  }
  return `maintenance: ${parts.join(', ')}`;
}
