import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLogger } from './log.js';
import { captureLogs } from './testing/log-capture.js';

afterEach(() => resetLogger());

import { openDb } from './db/index.js';
import {
  DEFAULT_MAINTENANCE_HOURS,
  MAINTENANCE_DUE_NAME,
  maintenanceIntervalMs,
  startMaintenance,
} from './maintenance-sweeper.js';
import { startServer } from './server.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let db: Database.Database;
beforeEach(() => {
  db = openDb(':memory:').sqlite;
});
afterEach(() => {
  db.close();
});

const HOUR = 3_600_000;
const okResult = () => ({ ok: true, checkpoint: 'TRUNCATE' as const, vacuumed: false, freePages: 0, pageCount: 10 });

describe('startMaintenance', () => {
  it('ticks on the interval (not at start), logs a summary and stops on stop()', () => {
    vi.useFakeTimers();
    const run = vi.fn(() => ({
      ok: true,
      checkpoint: 'TRUNCATE' as const,
      vacuumed: false,
      freePages: 0,
      pageCount: 10,
    }));
    const log = vi.fn();
    const m = startMaintenance(db, { everyMs: 1000, run, log });
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2500);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith(db);
    expect(log.mock.calls[0]![0]).toBe('maintenance: optimize, checkpoint TRUNCATE, no vacuum (0/10 pages free)');
    m.stop();
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is a no-op with everyMs 0', () => {
    vi.useFakeTimers();
    const run = vi.fn(() => ({ ok: true }));
    startMaintenance(db, { everyMs: 0, run }).stop();
    vi.advanceTimersByTime(10_000);
    expect(run).not.toHaveBeenCalled();
  });

  it('logs a failing pass (even a throwing one) and keeps ticking', () => {
    vi.useFakeTimers();
    const run = vi
      .fn()
      .mockImplementationOnce(() => ({ ok: false, error: 'database is locked' }))
      .mockImplementationOnce(() => {
        throw new Error('boom');
      })
      .mockReturnValue({
        ok: true,
        checkpoint: 'PASSIVE',
        busy: true,
        vacuumed: true,
        bytesBefore: 4 * 1024 * 1024,
        bytesAfter: 1024 * 1024,
      });
    const log = vi.fn();
    const m = startMaintenance(db, { everyMs: 1000, run, log });
    vi.advanceTimersByTime(3000);
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'maintenance failed: database is locked',
      'maintenance failed: boom',
      'maintenance: optimize, checkpoint PASSIVE (TRUNCATE was busy), vacuum 4.0 MB -> 1.0 MB',
    ]);
    m.stop();
  });

  it('a restart (or leader change) keeps the stored due time instead of starting a new interval', () => {
    vi.useFakeTimers();
    const run = vi.fn(okResult);
    const log = vi.fn();
    const blue = startMaintenance(db, { everyMs: 24 * HOUR, run, log, holder: 'blue' }); // seeds the due time
    const due = (
      db.prepare('SELECT expires_at FROM leases WHERE name = ?').get(MAINTENANCE_DUE_NAME) as { expires_at: string }
    ).expires_at;
    expect(Date.parse(due)).toBe(Date.now() + 24 * HOUR);
    // Deploys every 6 h: each new instance starts a fresh timer, but the pass still runs ~24 h after seeding.
    let current = blue;
    for (const colour of ['green', 'blue', 'green']) {
      vi.advanceTimersByTime(6 * HOUR);
      current.stop();
      current = startMaintenance(db, { everyMs: 24 * HOUR, run, log, holder: colour });
    }
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6 * HOUR); // 24 h after seeding: due, picked up by the current instance's check
    expect(run).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT holder FROM leases WHERE name = ?').get(MAINTENANCE_DUE_NAME)).toEqual({
      holder: 'green',
    });
    current.stop();
  });

  it('two instances on one DB run a due pass once', () => {
    vi.useFakeTimers();
    const run = vi.fn(okResult);
    const a = startMaintenance(db, { everyMs: 1000, run, log: () => {}, holder: 'a' });
    const b = startMaintenance(db, { everyMs: 1000, run, log: () => {}, holder: 'b' });
    vi.advanceTimersByTime(3000);
    expect(run).toHaveBeenCalledTimes(3); // due at 1, 2 and 3 s; each claimed by one of them
    a.stop();
    b.stop();
  });

  it('a shorter interval pulls a far due time in', () => {
    vi.useFakeTimers();
    const run = vi.fn(okResult);
    startMaintenance(db, { everyMs: 24 * HOUR, run, log: () => {} }).stop(); // due in 24 h
    const short = startMaintenance(db, { everyMs: 2000, run, log: () => {} }); // pulled in to 2 s
    vi.advanceTimersByTime(3000);
    expect(run).toHaveBeenCalledTimes(1);
    short.stop();
  });

  it('a failing due check is logged and skipped', () => {
    vi.useFakeTimers();
    const logs = captureLogs();
    const run = vi.fn(okResult);
    const m = startMaintenance({} as Database.Database, { everyMs: 1000, run, log: () => {} });
    vi.advanceTimersByTime(1000);
    expect(run).not.toHaveBeenCalled();
    expect(logs.records[0]).toMatchObject({
      level: 'error',
      subsystem: 'sweeper',
      sweeper: 'maintenance',
      msg: 'maintenance due check failed',
    });
    m.stop();
  });
});

describe('maintenanceIntervalMs', () => {
  it('parses AWM_MAINTENANCE_HOURS', () => {
    expect(maintenanceIntervalMs(undefined)).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('0')).toBe(0);
    expect(maintenanceIntervalMs('0.5')).toBe(1_800_000);
    const logs = captureLogs();
    expect(maintenanceIntervalMs('-1')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('soon')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(logs.records.filter((r) => r.level === 'warn')).toHaveLength(2);
  });
});

describe('startServer maintenance', () => {
  it('runs on the server connection and close() stops it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-maint-srv-'));
    const logs = captureLogs();
    const errors = () => logs.records.filter((r) => r.level === 'error');
    try {
      const server = await startServer({
        port: 0,
        dbPath: join(dir, 'awm.db'),
        awmHome: dir,
        quiet: true,
        handleSignals: false,
        webhooks: false,
        archiveAfterDays: 0,
        maintenanceEveryMs: 20,
      });
      expect(statSync(join(dir, 'awm.db-wal')).size).toBeGreaterThan(0); // migrations at open
      await new Promise((r) => setTimeout(r, 80)); // a few passes on the open DB: no failures
      expect(errors()).toEqual([]);
      expect(statSync(join(dir, 'awm.db-wal')).size).toBe(0); // checkpoint(TRUNCATE) ran
      await server.close();
      await new Promise((r) => setTimeout(r, 80)); // a tick after close would fail on the closed DB
      expect(errors()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
