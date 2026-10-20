import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackupCopy } from './backup-copy.js';
import {
  applyRetention,
  BACKUP_DUE_NAME,
  BACKUP_STATE_FILE,
  parseBackupEnv,
  readBackupState,
  readBackupStatus,
  resolveBackupConfig,
  runBackup,
  startBackupScheduler,
} from './backup-scheduler.js';
import { openDb } from './db/index.js';
import { claimDueAt, seedDueAt } from './leader.js';
import { startServer } from './server.js';

let dir: string;
let sqlite: Database.Database;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'awm-backup-sched-'));
  dbPath = join(dir, 'awm.db');
  sqlite = openDb(dbPath).sqlite;
});
afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;
const leaseDue = () =>
  sqlite.prepare('SELECT expires_at FROM leases WHERE name = ?').pluck().get(BACKUP_DUE_NAME) as string | undefined;

describe('parseBackupEnv', () => {
  const quiet = () => {};
  it('has defaults', () => {
    const c = parseBackupEnv({}, quiet);
    expect(c).toMatchObject({ enabled: true, cron: '0 3 * * *', keep: 14, maxAgeDays: 30 });
    expect(c.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
  it('reads the variables', () => {
    expect(
      parseBackupEnv(
        {
          AWM_BACKUP_CRON: '*/5 * * * *',
          AWM_BACKUP_TZ: 'Europe/Warsaw',
          AWM_BACKUP_KEEP: '3',
          AWM_BACKUP_MAX_AGE_DAYS: '0',
        },
        quiet,
      ),
    ).toEqual({ enabled: true, cron: '*/5 * * * *', timeZone: 'Europe/Warsaw', keep: 3, maxAgeDays: 0 });
  });
  it.each(['off', 'none', '0', 'false', 'OFF'])('disables on %s', (v) => {
    expect(parseBackupEnv({ AWM_BACKUP_CRON: v }, quiet).enabled).toBe(false);
  });
  it('warns and falls back on invalid values', () => {
    const warn = vi.fn();
    const c = parseBackupEnv(
      { AWM_BACKUP_CRON: 'nope', AWM_BACKUP_TZ: 'Mars/Base', AWM_BACKUP_KEEP: '-2', AWM_BACKUP_MAX_AGE_DAYS: 'x' },
      warn,
    );
    expect(c).toMatchObject({ enabled: true, cron: '0 3 * * *', keep: 14, maxAgeDays: 30 });
    expect(warn).toHaveBeenCalledTimes(4);
  });
  it('resolveBackupConfig: options override env, false and :memory: disable', () => {
    expect(resolveBackupConfig('/x/awm.db', { cron: '1 2 * * *', keep: 1 }, {})).toMatchObject({
      enabled: true,
      cron: '1 2 * * *',
      keep: 1,
      maxAgeDays: 30,
    });
    expect(resolveBackupConfig('/x/awm.db', false, {}).enabled).toBe(false);
    expect(resolveBackupConfig(':memory:', undefined, {}).enabled).toBe(false);
  });
});

describe('applyRetention', () => {
  const now = Date.UTC(2026, 5, 30, 12);
  const touch = (name: string, ageDays: number) => {
    const p = join(dir, name);
    writeFileSync(p, 'x');
    const t = new Date(now - ageDays * DAY);
    utimesSync(p, t, t);
  };
  const left = () =>
    readdirSync(dir)
      .filter((n) => !n.startsWith('awm.db'))
      .sort();

  it('keeps the newest N per group, by the stamp in the name', () => {
    for (let i = 1; i <= 5; i++) touch(`awm-2026062${i}-030000.db`, 0); // same mtime: the name decides
    touch('awm-deploy-20260601-000000.db', 0);
    touch('awm-deploy-20260602-000000.db', 0);
    touch('awm-deploy-20260603-000000.db', 0);
    const pruned = applyRetention(dir, { keep: 2, maxAgeDays: 0 }, now);
    expect(pruned.sort()).toEqual([
      'awm-20260621-030000.db',
      'awm-20260622-030000.db',
      'awm-20260623-030000.db',
      'awm-deploy-20260601-000000.db',
    ]);
    expect(left()).toEqual([
      'awm-20260624-030000.db',
      'awm-20260625-030000.db',
      'awm-deploy-20260602-000000.db',
      'awm-deploy-20260603-000000.db',
    ]);
  });

  it('deletes files older than maxAgeDays but always keeps the newest of a group', () => {
    touch('awm-20260101-030000.db', 100);
    touch('awm-20260201-030000.db', 90);
    touch('awm-20260620-030000.db', 10);
    touch('awm-deploy-20260101-000000.db', 200);
    const pruned = applyRetention(dir, { keep: 0, maxAgeDays: 30 }, now);
    expect(pruned.sort()).toEqual(['awm-20260101-030000.db', 'awm-20260201-030000.db']);
    expect(left()).toEqual(['awm-20260620-030000.db', 'awm-deploy-20260101-000000.db']); // a lone old deploy backup stays
  });

  it('keep 0 and maxAge 0 delete nothing; foreign files are never touched', () => {
    touch('awm-20260101-030000.db', 400);
    touch('awm-20260102-030000.db', 399);
    touch('awm-pre-import-20260101-030000.db', 400);
    touch('awm-pre-restore-20260101-030000.db', 400);
    touch('notes.txt', 400);
    touch(BACKUP_STATE_FILE, 400);
    expect(applyRetention(dir, { keep: 0, maxAgeDays: 0 }, now)).toEqual([]);
    expect(applyRetention(dir, { keep: 1, maxAgeDays: 1 }, now)).toEqual(['awm-20260101-030000.db']);
    expect(left()).toEqual([
      'awm-20260102-030000.db',
      'awm-backup-state.json',
      'awm-pre-import-20260101-030000.db',
      'awm-pre-restore-20260101-030000.db',
      'notes.txt',
    ]);
  });

  it('prunes raw .db and compressed .db.gz of one group together', () => {
    touch('awm-20260101-030000.db', 50); // old raw backups from before compression
    touch('awm-20260102-030000.db', 49);
    touch('awm-20260620-030000.db.gz', 2);
    touch('awm-20260621-030000-2.db.gz', 1);
    touch('awm-deploy-20260101-000000.db', 50);
    touch('awm-deploy-20260620-000000.db.gz', 1);
    touch('awm-pre-import-20260101-030000.db.gz', 400);
    const pruned = applyRetention(dir, { keep: 2, maxAgeDays: 30 }, now);
    expect(pruned.sort()).toEqual([
      'awm-20260101-030000.db',
      'awm-20260102-030000.db',
      'awm-deploy-20260101-000000.db',
    ]);
    expect(left()).toEqual([
      'awm-20260620-030000.db.gz',
      'awm-20260621-030000-2.db.gz',
      'awm-deploy-20260620-000000.db.gz',
      'awm-pre-import-20260101-030000.db.gz',
    ]);
  });

  it('counts -2 suffixed names in the scheduled group and tolerates a missing directory', () => {
    touch('awm-20260620-030000.db', 1);
    touch('awm-20260620-030000-2.db', 1);
    expect(applyRetention(dir, { keep: 1, maxAgeDays: 0 }, now)).toHaveLength(1);
    expect(applyRetention(join(dir, 'missing'), { keep: 1, maxAgeDays: 1 }, now)).toEqual([]);
  });
});

describe('runBackup', () => {
  const env = () => ({ AWM_BACKUP_DIR: join(dir, 'bk') });

  it('writes the backup and the state file, prunes', async () => {
    const bk = join(dir, 'bk');
    mkdirSync(bk);
    writeFileSync(join(bk, 'awm-20200101-000000.db'), 'old');
    writeFileSync(join(bk, 'awm-20200102-000000.db'), 'old2');
    const r = await runBackup(sqlite, dbPath, { keep: 2, maxAgeDays: 0 }, { env: env() });
    expect(r.ok).toBe(true);
    expect(r.file).toMatch(/^awm-\d{8}-\d{6}\.db\.gz$/);
    expect(r.bytes).toBeGreaterThan(0);
    expect(r.pruned).toEqual(['awm-20200101-000000.db']);
    expect(existsSync(join(bk, r.file))).toBe(true);
    expect(readBackupState(bk)).toEqual(r);
    expect(readdirSync(bk).some((n) => n.includes('.tmp-'))).toBe(false);
  });

  it('AWM_BACKUP_COMPRESS=off writes a raw .db; an off-host directory copy gets the .db.gz and prunes old .db there', async () => {
    const raw = await runBackup(
      sqlite,
      dbPath,
      { keep: 0, maxAgeDays: 0 },
      { env: { ...env(), AWM_BACKUP_COMPRESS: 'off' } },
    );
    expect(raw.file).toMatch(/^awm-\d{8}-\d{6}\.db$/);

    const target = join(dir, 'offhost');
    mkdirSync(target);
    writeFileSync(join(target, 'awm-20200101-000000.db'), 'old');
    writeFileSync(join(target, 'awm-20200102-000000.db'), 'old2');
    const cfg = { keep: 2, maxAgeDays: 0 };
    const copy = createBackupCopy({ AWM_BACKUP_COPY: target }, { prune: (d) => applyRetention(d, cfg) })!;
    const r = await runBackup(sqlite, dbPath, cfg, { env: env(), copy });
    expect(r).toMatchObject({ ok: true, copy: { ok: true, target } });
    expect(r.file).toMatch(/\.db\.gz$/);
    expect(readdirSync(target).sort()).toEqual(['awm-20200102-000000.db', r.file]);
    const head = readFileSync(join(target, r.file)).subarray(0, 2);
    expect([head[0], head[1]]).toEqual([0x1f, 0x8b]);
  });

  it('records a backup failure', async () => {
    const mem = openDb(':memory:').sqlite;
    const r = await runBackup(mem, dbPath, { keep: 1, maxAgeDays: 0 }, { env: env() });
    mem.close();
    expect(r).toMatchObject({ ok: false, stage: 'backup', file: '', pruned: [] });
    expect(r.error).toMatch(/in-memory/);
    expect(readBackupState(join(dir, 'bk'))?.ok).toBe(false);
  });

  it('a retention failure keeps the backup ok but records the error', async () => {
    const bk = join(dir, 'bk');
    // a directory named like a backup cannot be removed with rmSync(force) without recursive: retention throws
    mkdirSync(join(bk, 'awm-20200101-000000.db'), { recursive: true });
    const r = await runBackup(sqlite, dbPath, { keep: 1, maxAgeDays: 0 }, { env: env() });
    expect(r.ok).toBe(true);
    expect(r.stage).toBe('retention');
    expect(r.error).toBeTruthy();
    expect(existsSync(join(bk, r.file))).toBe(true);
  });

  it('copy seam: result recorded, failure marks the run failed at stage copy', async () => {
    const copy = vi.fn(async (f: string) => ({ ok: true, target: `remote:${f}` }));
    const ok = await runBackup(sqlite, dbPath, { keep: 0, maxAgeDays: 0 }, { env: env(), copy });
    expect(copy).toHaveBeenCalledWith(join(dir, 'bk', ok.file));
    expect(ok).toMatchObject({ ok: true, copy: { ok: true } });
    const bad = await runBackup(
      sqlite,
      dbPath,
      { keep: 0, maxAgeDays: 0 },
      { env: env(), copy: async () => ({ ok: false, error: 'no route' }) },
    );
    expect(bad).toMatchObject({ ok: false, stage: 'copy', error: 'no route' });
    const thrown = await runBackup(
      sqlite,
      dbPath,
      { keep: 0, maxAgeDays: 0 },
      {
        env: env(),
        copy: async () => {
          throw new Error('x');
        },
      },
    );
    expect(thrown).toMatchObject({ ok: false, stage: 'copy', error: 'x', copy: { ok: false } });
  });
});

describe('due time (seedDueAt / claimDueAt)', () => {
  it('seeds when absent, pulls a later due time in, claims once and jumps to the next run', () => {
    const t0 = Date.UTC(2026, 0, 1, 12);
    const iso = (ms: number) => new Date(ms).toISOString();
    seedDueAt(sqlite, 'backup', 'a', iso(t0 + 3600_000));
    seedDueAt(sqlite, 'backup', 'a', iso(t0 + 7200_000)); // later: ignored
    expect(leaseDue()).toBe(iso(t0 + 3600_000));
    seedDueAt(sqlite, 'backup', 'a', iso(t0 + 1800_000)); // earlier: pulled in
    expect(leaseDue()).toBe(iso(t0 + 1800_000));
    expect(claimDueAt(sqlite, 'backup', 'a', iso(t0 + 9e6), t0)).toBe(false);
    const later = t0 + 2 * DAY; // two days of downtime: one claim, the due time moves to the next run after now
    expect(claimDueAt(sqlite, 'backup', 'a', iso(later + 3600_000), later)).toBe(true);
    expect(claimDueAt(sqlite, 'backup', 'b', iso(later + 3600_000), later)).toBe(false);
    expect(leaseDue()).toBe(iso(later + 3600_000));
  });
});

describe('startBackupScheduler', () => {
  const cfg = { enabled: true, cron: '0 3 * * *', timeZone: 'UTC', keep: 14, maxAgeDays: 30 };
  const env = () => ({ AWM_BACKUP_DIR: join(dir, 'bk') });

  it('runs once when due, never early, reports and schedules the next run', async () => {
    let now = Date.UTC(2026, 5, 10, 2, 0);
    const onResult = vi.fn();
    const s = startBackupScheduler(sqlite, dbPath, cfg, {
      now: () => now,
      env: env(),
      onResult,
      quiet: true,
      holder: 'h',
    });
    expect(leaseDue()).toBe('2026-06-10T03:00:00.000Z');
    await s.tick();
    expect(onResult).not.toHaveBeenCalled();
    now = Date.UTC(2026, 5, 10, 3, 0, 30);
    await s.tick();
    await s.tick();
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult.mock.calls[0]![0]).toMatchObject({ ok: true });
    expect(leaseDue()).toBe('2026-06-11T03:00:00.000Z');
    now = Date.UTC(2026, 5, 20, 5, 0); // long downtime: a single run, not one per missed day
    await s.tick();
    await s.tick();
    expect(onResult).toHaveBeenCalledTimes(2);
    expect(leaseDue()).toBe('2026-06-21T03:00:00.000Z');
    s.stop();
  });

  it('does not overlap a run in flight and logs the summary line', async () => {
    let now = Date.UTC(2026, 5, 10, 2, 0);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const copy = vi.fn(async () => {
      await gate;
      return { ok: true };
    });
    const log = vi.fn();
    const s = startBackupScheduler(
      sqlite,
      dbPath,
      { ...cfg, cron: '* * * * *' },
      { now: () => now, env: env(), copy, holder: 'h', log },
    );
    now += 61_000;
    const first = s.tick();
    now += 61_000;
    await s.tick(); // in flight: ignored
    await vi.waitFor(() => expect(copy).toHaveBeenCalledTimes(1));
    expect(copy).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^\[awm\] backup: wrote awm-\d{8}-\d{6}\.db\.gz \(.+\) in \d+\.\ds; pruned 0$/),
      expect.objectContaining({ ok: true }),
    );
    s.stop();
  });

  it('a disabled config does nothing', async () => {
    const s = startBackupScheduler(sqlite, dbPath, { ...cfg, enabled: false }, { env: env() });
    await s.tick();
    expect(leaseDue()).toBeUndefined();
    s.stop();
  });
});

/** A free port: the Host allowlist needs the requested port (0 is not matched). */
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

describe('readBackupStatus / GET /api/health/details', () => {
  it('reports schedule, next run and last run', () => {
    const env = { AWM_BACKUP_DIR: join(dir, 'bk') };
    const cfg = { enabled: true, cron: '0 3 * * *', timeZone: 'UTC', keep: 14, maxAgeDays: 30 };
    expect(readBackupStatus(sqlite, dbPath, cfg, env)).toMatchObject({
      enabled: true,
      nextRunAt: null,
      last: null,
      dir: join(dir, 'bk'),
    });
    startBackupScheduler(sqlite, dbPath, cfg, { env, quiet: true }).stop();
    expect(readBackupStatus(sqlite, dbPath, cfg, env).nextRunAt).toBe(leaseDue());
    expect(readBackupStatus(sqlite, dbPath, { ...cfg, enabled: false }, env).nextRunAt).toBeNull();
  });

  it('is served authenticated by the server', async () => {
    const bk = join(dir, 'srv-bk');
    vi.stubEnv('AWM_BACKUP_DIR', bk);
    vi.stubEnv('AWM_TOKEN_LOOPBACK', '1');
    const srv = await startServer({
      dbPath: join(dir, 'srv.db'),
      port: await freePort(),
      awmHome: dir,
      handleSignals: false,
      webhooks: false,
      push: false,
      schedulerIntervalMs: 0,
      quiet: true,
      token: 'secret-token-0123456789',
    });
    try {
      expect((await fetch(`${srv.url}/api/health/details`)).status).toBe(401);
      expect((await fetch(`${srv.url}/api/health`)).status).toBe(200);
      const res = await fetch(`${srv.url}/api/health/details`, {
        headers: { Authorization: 'Bearer secret-token-0123456789' },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        backup: { enabled: boolean; dir: string; keep: number; nextRunAt: string | null; last: unknown };
      };
      expect(body.backup).toMatchObject({ enabled: true, dir: bk, keep: 14, last: null });
      expect(body.backup.nextRunAt).toMatch(/T/);
    } finally {
      await srv.close();
      vi.unstubAllEnvs();
    }
  });
});
