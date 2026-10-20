import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import Database from 'better-sqlite3';
import { applyRetention, parseBackupEnv } from '../backup-scheduler.js';
import {
  backupDb,
  backupDir,
  defaultBackupPath,
  inspectBackup,
  isServerRunning,
  type RestoreOptions,
  restoreDb,
  withPlainBackup,
} from '../db/maintenance.js';

/** Console / terminal access of the backup commands (injectable for tests). */
export interface BackupIo {
  out(line: string): void;
  err(line: string): void;
  /** Whether stdin is an interactive terminal (the import prompt needs one). */
  isTTY: boolean;
  /** Asks a question and returns the answer. */
  prompt(question: string): Promise<string>;
}

export function defaultBackupIo(): BackupIo {
  return {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    isTTY: Boolean(process.stdin.isTTY),
    prompt: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface BackupCommandOptions {
  /** Output file (default `defaultBackupPath(dbPath)`, a `.db.gz`); a name ending in `.gz` is gzip-compressed, anything else raw. */
  out?: string;
  dbPath: string;
  force?: boolean;
  now?: Date;
}

/**
 * `awm backup`: a consistent snapshot of the database through a read-only connection (works while the server
 * runs), gzip-compressed when the output ends in `.gz` (the default name does unless `AWM_BACKUP_COMPRESS=off`).
 * Never creates or migrates the source database. Returns the exit code (0 ok, 1 error).
 */
export async function runBackupCommand(opts: BackupCommandOptions, io: BackupIo): Promise<number> {
  try {
    if (opts.dbPath === ':memory:') throw new Error('Cannot back up an in-memory database (--db :memory:).');
    if (!existsSync(opts.dbPath)) throw new Error(`Database not found: ${opts.dbPath} (use --db or AWM_DB_PATH)`);
    const out = resolve(opts.out ?? defaultBackupPath(opts.dbPath, opts.now));
    const sqlite = new Database(opts.dbPath, { readonly: true, fileMustExist: true });
    try {
      sqlite.pragma('busy_timeout = 5000');
      const r = await backupDb(sqlite, out, { force: opts.force ?? false });
      io.out(
        `Backup written: ${r.path} (${formatBytes(r.bytes)}; ${plural(r.projects, 'project')}, ${plural(r.tasks, 'task')})`,
      );
    } finally {
      sqlite.close();
    }
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export interface BackupPruneCommandOptions {
  /** Directory to prune (default `AWM_BACKUP_DIR`, else `<db dir>/backups`). */
  dir?: string;
  dbPath: string;
  /** Environment for `AWM_BACKUP_KEEP` / `AWM_BACKUP_MAX_AGE_DAYS` (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

/**
 * `awm backup-prune`: the retention of the scheduled backup (`applyRetention` with `AWM_BACKUP_KEEP` /
 * `AWM_BACKUP_MAX_AGE_DAYS`) on the backup directory, run by `scripts/deploy.mjs` after its own backup.
 * Never touches the database. Returns the exit code (0 ok, 1 error).
 */
export function runBackupPruneCommand(opts: BackupPruneCommandOptions, io: BackupIo): number {
  try {
    const env = opts.env ?? process.env;
    const dir = resolve(opts.dir ?? backupDir(opts.dbPath, env));
    const { keep, maxAgeDays } = parseBackupEnv(env, (m) => io.err(m));
    const pruned = applyRetention(dir, { keep, maxAgeDays }, (opts.now ?? new Date()).getTime());
    io.out(
      pruned.length
        ? `Pruned ${plural(pruned.length, 'backup')} in ${dir} (keep ${keep}, max age ${maxAgeDays} days): ${pruned.join(', ')}`
        : `Nothing to prune in ${dir} (keep ${keep}, max age ${maxAgeDays} days).`,
    );
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

export interface ImportCommandOptions {
  file: string;
  dbPath: string;
  /** Skip the confirmation prompt (required when stdin is not a terminal). */
  yes?: boolean;
  /** Port of `awm serve` to probe (default 4000). */
  port?: number;
  /** Test hooks passed to `restoreDb`. */
  restore?: Pick<RestoreOptions, 'probe' | 'backupDir' | 'migrations' | 'now' | 'env'>;
}

/**
 * `awm import <file>`: replaces the database with a backup (full replace) after validation, a running-server
 * check and a y/N confirmation; a safety copy of the old database is written first. A `.gz` backup is gunzipped
 * to a temp file next to the database first (removed afterwards). Returns the exit code.
 */
export async function runImportCommand(opts: ImportCommandOptions, io: BackupIo): Promise<number> {
  try {
    const file = resolve(opts.file);
    const dbPath = opts.dbPath === ':memory:' ? opts.dbPath : resolve(opts.dbPath);
    if (dbPath === ':memory:') throw new Error('Cannot import into an in-memory database.');
    return await withPlainBackup(file, dirname(dbPath), (plain) => importPlain(file, plain, dbPath, opts, io));
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/** `runImportCommand` on the uncompressed `plain` copy of `file` (the name shown to the user). */
async function importPlain(
  file: string,
  plain: string,
  dbPath: string,
  opts: ImportCommandOptions,
  io: BackupIo,
): Promise<number> {
  const port = opts.port ?? 4000;
  const probe = opts.restore?.probe ?? isServerRunning;
  const info = inspectBackup(plain, opts.restore?.migrations);
  if (await probe(port)) {
    throw new Error(
      `An AWM server is running on port ${port}; stop it before importing (import replaces the database file).`,
    );
  }
  if (!opts.yes) {
    if (!io.isTTY) throw new Error('Refusing to import without confirmation: stdin is not a terminal, pass --yes.');
    const what = `${plural(info.projects, 'project')}, ${plural(info.tasks, 'task')}`;
    const current = existsSync(dbPath) ? 'replace' : 'create';
    const answer = await io.prompt(
      `This will ${current} ${dbPath} with ${file} (${what}); the current data is saved as a safety copy first. Continue? [y/N] `,
    );
    if (!/^y(es)?$/i.test(answer.trim())) {
      io.err('Import cancelled; nothing was changed.');
      return 1;
    }
  }
  const r = await restoreDb(plain, dbPath, { port, probe, ...opts.restore });
  const migrated = r.pendingMigrations.length ? r.pendingMigrations.join(', ') : 'none';
  io.out(
    `Restored ${dbPath} from ${file} (${plural(r.projects, 'project')}, ${plural(r.tasks, 'task')}; migrated: ${migrated}). ` +
      `Safety copy: ${r.safetyCopy ?? '(none, there was no database)'}. ` +
      "Restart 'awm serve' and have agents call register_agent again.",
  );
  return 0;
}
