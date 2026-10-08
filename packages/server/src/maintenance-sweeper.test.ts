import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_MAINTENANCE_HOURS, maintenanceIntervalMs, startMaintenance } from './maintenance-sweeper.js';
import { startServer } from './server.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const fakeDb = {} as Database.Database;

describe('startMaintenance', () => {
  it('ticks on the interval (not at start), logs a summary and stops on stop()', () => {
    vi.useFakeTimers();
    const run = vi.fn(() => ({ ok: true, checkpoint: 'TRUNCATE' as const, vacuumed: false, freePages: 0, pageCount: 10 }));
    const log = vi.fn();
    const m = startMaintenance(fakeDb, { everyMs: 1000, run, log });
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2500);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith(fakeDb);
    expect(log.mock.calls[0]![0]).toBe('[awm] maintenance: optimize, checkpoint TRUNCATE, no vacuum (0/10 pages free)');
    m.stop();
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is a no-op with everyMs 0', () => {
    vi.useFakeTimers();
    const run = vi.fn(() => ({ ok: true }));
    startMaintenance(fakeDb, { everyMs: 0, run }).stop();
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
      .mockReturnValue({ ok: true, checkpoint: 'PASSIVE', busy: true, vacuumed: true, bytesBefore: 4 * 1024 * 1024, bytesAfter: 1024 * 1024 });
    const log = vi.fn();
    const m = startMaintenance(fakeDb, { everyMs: 1000, run, log });
    vi.advanceTimersByTime(3000);
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      '[awm] maintenance failed: database is locked',
      '[awm] maintenance failed: boom',
      '[awm] maintenance: optimize, checkpoint PASSIVE (TRUNCATE was busy), vacuum 4.0 MB -> 1.0 MB',
    ]);
    m.stop();
  });
});

describe('maintenanceIntervalMs', () => {
  it('parses AWM_MAINTENANCE_HOURS', () => {
    expect(maintenanceIntervalMs(undefined)).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('0')).toBe(0);
    expect(maintenanceIntervalMs('0.5')).toBe(1_800_000);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(maintenanceIntervalMs('-1')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
    expect(maintenanceIntervalMs('soon')).toBe(DEFAULT_MAINTENANCE_HOURS * 3_600_000);
  });
});

describe('startServer maintenance', () => {
  it('runs on the server connection and close() stops it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'awm-maint-srv-'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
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
      expect(errors).not.toHaveBeenCalled();
      expect(statSync(join(dir, 'awm.db-wal')).size).toBe(0); // checkpoint(TRUNCATE) ran
      await server.close();
      await new Promise((r) => setTimeout(r, 80)); // a tick after close would fail on the closed DB
      expect(errors).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
