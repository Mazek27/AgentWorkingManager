import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  type BackupCopyResult,
  type BackupLastRun,
  BackupLastRunSchema,
  type BackupStatus,
  cronProblem,
  isValidTimeZone,
  nextCronRun,
} from '@awm/shared';
import type Database from 'better-sqlite3';
import { createBackupCopy } from './backup-copy.js';
import { backupDb, backupDir, defaultBackupPath, uniquePath } from './db/maintenance.js';
import { claimDueAt, processHolderId, seedDueAt } from './leader.js';
import { logger } from './log.js';

/** Fields of every backup log record (subsystem `sweeper`, like the maintenance pass). */
const LOG_FIELDS = { sweeper: 'backup' } as const;
const log = () => logger('sweeper');

/** `leases` row holding the next scheduled backup due time (CONTRACT "Leader lease"). */
export const BACKUP_DUE_NAME = 'backup';
export const DEFAULT_BACKUP_CRON = '0 3 * * *';
export const DEFAULT_BACKUP_KEEP = 14;
export const DEFAULT_BACKUP_MAX_AGE_DAYS = 30;
/** Time between due checks, so a new leader picks up an overdue backup within a minute. */
export const BACKUP_CHECK_MS = 60_000;
/** State file in the backup directory; read by `GET /api/health/details` on any instance. */
export const BACKUP_STATE_FILE = 'awm-backup-state.json';

export type { BackupCopyResult, BackupLastRun, BackupStatus };

export interface BackupConfig {
  enabled: boolean;
  cron: string;
  timeZone: string;
  /** Newest files to keep per group; `0` = no count limit. */
  keep: number;
  /** Delete files older than this many days; `0` = no age limit. */
  maxAgeDays: number;
}

/** Overrides of the env-derived config (server option `backup`). */
export type BackupScheduleOptions = Partial<BackupConfig> & {
  /** Off-host copy, called with the new backup file after it was written and retention ran; default from env `AWM_BACKUP_COPY` (+ `AWM_BACKUP_COPY_TIMEOUT_SEC`). */
  copy?: (file: string) => Promise<BackupCopyResult>;
  /** Called after every run (also failed ones) with the state that was written. */
  onResult?: (result: BackupLastRun) => void;
  /** Holder id written with the claimed due time (default `processHolderId()`). */
  holder?: string;
  /** Clock in ms (default `Date.now`); injectable for tests. */
  now?: () => number;
  /** Time between due checks (default 60 s). */
  checkMs?: number;
  /** Silence the success log line (failures are still logged). */
  quiet?: boolean;
  /** Sink for the per-run summary line (default the `sweeper` logger: info on success, error on failure). */
  log?: (line: string, result: BackupLastRun) => void;
  /** Environment (default process.env): `AWM_BACKUP_DIR`. */
  env?: NodeJS.ProcessEnv;
};

const OFF_WORDS = new Set(['off', 'none', '0', 'false']);

function processTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function nonNegativeInt(name: string, value: string | undefined, fallback: number, warn: (m: string) => void): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    warn(`[awm] ignoring ${name}=${value} (not a number >= 0); using ${fallback}`);
    return fallback;
  }
  return Math.floor(n);
}

/** Config from `AWM_BACKUP_CRON`, `AWM_BACKUP_TZ`, `AWM_BACKUP_KEEP`, `AWM_BACKUP_MAX_AGE_DAYS`. Invalid values warn and use the default. */
export function parseBackupEnv(
  env: NodeJS.ProcessEnv = process.env,
  warn: (m: string) => void = (m) => log().warn(m, LOG_FIELDS),
): BackupConfig {
  const rawCron = env.AWM_BACKUP_CRON?.trim();
  let enabled = true;
  let cron = DEFAULT_BACKUP_CRON;
  if (rawCron) {
    if (OFF_WORDS.has(rawCron.toLowerCase())) enabled = false;
    else {
      const problem = cronProblem(rawCron);
      if (problem) warn(`[awm] ignoring AWM_BACKUP_CRON=${rawCron} (${problem}); using ${DEFAULT_BACKUP_CRON}`);
      else cron = rawCron;
    }
  }
  const fallbackTz = processTimeZone();
  let timeZone = fallbackTz;
  const rawTz = env.AWM_BACKUP_TZ?.trim();
  if (rawTz) {
    if (isValidTimeZone(rawTz)) timeZone = rawTz;
    else warn(`[awm] ignoring AWM_BACKUP_TZ=${rawTz} (unknown time zone); using ${fallbackTz}`);
  }
  return {
    enabled,
    cron,
    timeZone,
    keep: nonNegativeInt('AWM_BACKUP_KEEP', env.AWM_BACKUP_KEEP, DEFAULT_BACKUP_KEEP, warn),
    maxAgeDays: nonNegativeInt(
      'AWM_BACKUP_MAX_AGE_DAYS',
      env.AWM_BACKUP_MAX_AGE_DAYS,
      DEFAULT_BACKUP_MAX_AGE_DAYS,
      warn,
    ),
  };
}

/** Env config with the explicit option fields on top; `:memory:` databases never back up. */
export function resolveBackupConfig(
  dbPath: string,
  opts: BackupScheduleOptions | false | undefined,
  env: NodeJS.ProcessEnv = process.env,
): BackupConfig {
  const base = parseBackupEnv(env);
  if (opts === false || dbPath === ':memory:' || dbPath === '') return { ...base, enabled: false };
  const o = opts ?? {};
  return {
    enabled: o.enabled ?? base.enabled,
    cron: o.cron ?? base.cron,
    timeZone: o.timeZone ?? base.timeZone,
    keep: o.keep ?? base.keep,
    maxAgeDays: o.maxAgeDays ?? base.maxAgeDays,
  };
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

// `.db` (older backups, `AWM_BACKUP_COMPRESS=off`) and `.db.gz` share a group, so both age out together.
const SCHEDULED_RE = /^awm-(\d{8}-\d{6})(?:-\d+)?\.db(?:\.gz)?$/;
const DEPLOY_RE = /^awm-deploy-(\d{8}-\d{6})(?:-\d+)?\.db(?:\.gz)?$/;
const DAY_MS = 86_400_000;

/**
 * Prunes `dir`: the scheduled / manual default names (`awm-<stamp>[-n].db[.gz]`) and the deploy backups
 * (`awm-deploy-<stamp>.db[.gz]`) are separate groups; raw and compressed files of one group are pruned together. Per group, newest first by the stamp in the name (mtime breaks ties),
 * the newest `keep` stay (`0` = all) and files older than `maxAgeDays` (`0` = never) go, but the newest file of a group
 * is never deleted. `awm-pre-import-*`, `awm-pre-restore-*` and every other file are untouched. Returns the deleted names.
 */
export function applyRetention(
  dir: string,
  opts: { keep: number; maxAgeDays: number },
  nowMs: number = Date.now(),
): string[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir);
  const pruned: string[] = [];
  for (const re of [SCHEDULED_RE, DEPLOY_RE]) {
    const files: { name: string; stamp: string; mtimeMs: number }[] = [];
    for (const name of names) {
      const m = re.exec(name);
      if (!m) continue;
      try {
        files.push({ name, stamp: m[1]!, mtimeMs: statSync(join(dir, name)).mtimeMs });
      } catch {}
    }
    files.sort((a, b) => (a.stamp === b.stamp ? b.mtimeMs - a.mtimeMs : a.stamp < b.stamp ? 1 : -1));
    files.forEach((f, i) => {
      if (i === 0) return; // the newest backup of a group always stays
      const overCount = opts.keep > 0 && i >= opts.keep;
      const tooOld = opts.maxAgeDays > 0 && nowMs - f.mtimeMs > opts.maxAgeDays * DAY_MS;
      if (!overCount && !tooOld) return;
      rmSync(join(dir, f.name), { force: true });
      pruned.push(f.name);
    });
  }
  return pruned;
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/** Atomic (tmp + rename) write of the last run into the backup directory. */
export function writeBackupState(dir: string, state: BackupLastRun): void {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, BACKUP_STATE_FILE);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, target);
}

/** The last run, or null when there is none or the file is unreadable. */
export function readBackupState(dir: string): BackupLastRun | null {
  try {
    const parsed = BackupLastRunSchema.safeParse(JSON.parse(readFileSync(join(dir, BACKUP_STATE_FILE), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** Body of `GET /api/health/details` `backup`: reads the lease row and the state file, not process memory. */
export function readBackupStatus(
  sqlite: Database.Database,
  dbPath: string,
  cfg: BackupConfig,
  env: NodeJS.ProcessEnv = process.env,
): BackupStatus {
  const dir = backupDir(dbPath, env);
  let nextRunAt: string | null = null;
  if (cfg.enabled) {
    try {
      const row = sqlite.prepare('SELECT expires_at FROM leases WHERE name = ?').get(BACKUP_DUE_NAME) as
        | { expires_at: string }
        | undefined;
      nextRunAt = row?.expires_at ?? null;
    } catch {
      nextRunAt = null;
    }
  }
  return {
    enabled: cfg.enabled,
    cron: cfg.cron,
    timeZone: cfg.timeZone,
    keep: cfg.keep,
    maxAgeDays: cfg.maxAgeDays,
    dir,
    nextRunAt,
    last: readBackupState(dir),
  };
}

// ---------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/** One-line summary for the log. */
export function backupSummary(r: BackupLastRun): string {
  if (!r.ok) {
    const tgt = r.stage === 'copy' && r.copy?.target ? ` [${r.copy.target}]` : '';
    return `[awm] backup failed${r.stage ? ` (${r.stage})` : ''}${tgt}: ${r.error ?? 'unknown error'}${r.file ? ` (${r.file})` : ''}`;
  }
  const copied = r.copy?.ok && r.copy.target ? `; copied to ${r.copy.target}` : '';
  const base = `[awm] backup: wrote ${r.file} (${humanSize(r.bytes)}) in ${(r.durationMs / 1000).toFixed(1)}s; pruned ${r.pruned.length}${copied}`;
  return r.error ? `${base}; ${r.stage ?? 'warning'} problem: ${r.error}` : base;
}

/**
 * One backup: `backupDb` to a fresh `awm-<stamp>.db.gz` (`.db` with `AWM_BACKUP_COMPRESS=off`) in the backup directory, retention, then the optional off-host
 * `copy`. Never throws; writes the state file (a failing write is logged, not fatal) and returns the state.
 * A retention failure keeps `ok: true` and records `stage: 'retention'` + `error`; a failed copy is `ok: false`,
 * `stage: 'copy'` (the local file exists and stays).
 */
export async function runBackup(
  sqlite: Database.Database,
  dbPath: string,
  cfg: Pick<BackupConfig, 'keep' | 'maxAgeDays'>,
  opts: Pick<BackupScheduleOptions, 'copy' | 'now' | 'env'> = {},
): Promise<BackupLastRun> {
  const clock = opts.now ?? Date.now;
  const started = clock();
  const dir = backupDir(dbPath, opts.env);
  const state: BackupLastRun = {
    lastRunAt: new Date(started).toISOString(),
    ok: true,
    file: '',
    bytes: 0,
    durationMs: 0,
    pruned: [],
  };
  let file = '';
  try {
    const out = uniquePath(defaultBackupPath(dbPath, new Date(started), opts.env));
    const res = await backupDb(sqlite, out);
    file = res.path;
    state.file = basename(file);
    state.bytes = res.bytes;
  } catch (err) {
    state.ok = false;
    state.stage = 'backup';
    state.error = errText(err);
  }
  if (state.ok) {
    try {
      state.pruned = applyRetention(dir, cfg, clock());
    } catch (err) {
      state.stage = 'retention';
      state.error = errText(err);
    }
    if (opts.copy) {
      try {
        const copy = await opts.copy(file);
        state.copy = copy;
        if (!copy.ok) {
          state.ok = false;
          state.stage = 'copy';
          state.error = copy.error ?? 'off-host copy failed';
        }
      } catch (err) {
        state.ok = false;
        state.stage = 'copy';
        state.error = errText(err);
        state.copy = { ok: false, error: state.error };
      }
    }
  }
  state.durationMs = Math.max(0, clock() - started);
  try {
    writeBackupState(dir, state);
  } catch (err) {
    log().error('backup: could not write the state file', { ...LOG_FIELDS, err });
  }
  return state;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export interface BackupScheduler {
  stop(): void;
  /** One due check now (tests); resolves after a claimed run finished. */
  tick(): Promise<void>;
}

/**
 * Scheduled backups on the leader: seeds the `backup` lease row with the next cron run, checks every minute whether it
 * has passed and claims a due run in one IMMEDIATE transaction (`claimDueAt`, moving the due time to the next run after
 * now, so a long downtime runs once). Never overlaps itself. The timer is unref'd.
 */
export function startBackupScheduler(
  sqlite: Database.Database,
  dbPath: string,
  cfg: BackupConfig,
  opts: BackupScheduleOptions = {},
): BackupScheduler {
  if (!cfg.enabled) return { stop() {}, async tick() {} };
  const clock = opts.now ?? Date.now;
  const holder = opts.holder ?? processHolderId();
  const next = (): string | null => nextCronRun(cfg.cron, new Date(clock()), cfg.timeZone)?.toISOString() ?? null;
  const checkFailed = (err: unknown) => log().error('backup due check failed', { ...LOG_FIELDS, err });
  const copy =
    opts.copy ??
    createBackupCopy(opts.env ?? process.env, {
      prune: (d) => applyRetention(d, cfg, clock()),
      warn: (m) => log().warn(m, LOG_FIELDS),
    });
  let running = false;
  let stopped = false;

  try {
    const n = next();
    if (n) seedDueAt(sqlite, BACKUP_DUE_NAME, holder, n);
  } catch (err) {
    checkFailed(err);
  }

  const tick = async () => {
    if (stopped || running) return;
    try {
      const n = next();
      if (!n || !claimDueAt(sqlite, BACKUP_DUE_NAME, holder, n, clock())) return;
    } catch (err) {
      checkFailed(err);
      return;
    }
    running = true;
    try {
      const result = await runBackup(sqlite, dbPath, cfg, {
        ...(copy ? { copy } : {}),
        now: clock,
        ...(opts.env ? { env: opts.env } : {}),
      });
      const line = backupSummary(result);
      if (opts.log) opts.log(line, result);
      else if (!result.ok) log().error(line, LOG_FIELDS);
      else if (!opts.quiet) log().info(line, LOG_FIELDS);
      try {
        opts.onResult?.(result);
      } catch (err) {
        log().error('backup onResult failed', { ...LOG_FIELDS, err });
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), opts.checkMs ?? BACKUP_CHECK_MS);
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    tick,
  };
}

const clipText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Activity row of a finished run (CONTRACT "Scheduled backups"): `backup.completed` or `backup.failed` plus its payload. */
export function backupActivity(r: BackupLastRun): {
  type: 'backup.completed' | 'backup.failed';
  payload: Record<string, unknown>;
} {
  if (r.ok) {
    const payload: Record<string, unknown> = {
      file: r.file,
      bytes: r.bytes,
      durationMs: r.durationMs,
      pruned: r.pruned.length,
    };
    if (r.copy?.ok && r.copy.target) payload.copied = clipText(r.copy.target, 200);
    if (r.stage === 'retention' && r.error) payload.retentionError = clipText(r.error, 500);
    return { type: 'backup.completed', payload };
  }
  const payload: Record<string, unknown> = {
    stage: r.stage ?? 'backup',
    error: clipText(r.error ?? 'unknown error', 500),
  };
  if (r.file) payload.file = r.file;
  if (r.copy && !r.copy.ok && r.copy.target) payload.copyTarget = clipText(r.copy.target, 200);
  return { type: 'backup.failed', payload };
}
