import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from './db/index.js';
import { acquireLease, claimDue, processHolderId, releaseLease, startLeaderLease } from './leader.js';

afterEach(() => {
  vi.useRealTimers();
});

const TTL = 15_000;

describe('acquireLease / releaseLease', () => {
  it('inserts, renews for the holder, refuses others until expiry, then lets them take over', () => {
    const { sqlite } = openDb(':memory:');
    expect(acquireLease(sqlite, 'leader', 'a', TTL, 1_000)).toBe(true);
    expect(acquireLease(sqlite, 'leader', 'b', TTL, 2_000)).toBe(false);
    expect(acquireLease(sqlite, 'leader', 'a', TTL, 10_000)).toBe(true); // renew: now expires at 25 s
    expect(acquireLease(sqlite, 'leader', 'b', TTL, 20_000)).toBe(false);
    expect(acquireLease(sqlite, 'leader', 'b', TTL, 25_000)).toBe(true); // expired: takeover
    expect(acquireLease(sqlite, 'leader', 'a', TTL, 26_000)).toBe(false);
    expect(sqlite.prepare('SELECT holder, expires_at FROM leases').get()).toEqual({
      holder: 'b',
      expires_at: new Date(40_000).toISOString(),
    });
    expect(acquireLease(sqlite, 'other', 'a', TTL, 26_000)).toBe(true); // leases are per name
    expect(releaseLease(sqlite, 'leader', 'a')).toBe(false); // not mine
    expect(releaseLease(sqlite, 'leader', 'b')).toBe(true);
    expect(acquireLease(sqlite, 'leader', 'a', TTL, 27_000)).toBe(true);
    sqlite.close();
  });

  it('processHolderId is unique per call', () => {
    expect(processHolderId()).not.toBe(processHolderId());
    expect(processHolderId()).toContain(`:${process.pid}:`);
  });
});

describe('claimDue', () => {
  it('seeds one interval out, lets one caller win each due run, and pulls a far due time in', () => {
    const { sqlite } = openDb(':memory:');
    const due = () =>
      sqlite.prepare("SELECT holder, expires_at FROM leases WHERE name = 'job'").get() as {
        holder: string;
        expires_at: string;
      };
    expect(claimDue(sqlite, 'job', 'a', 1_000, 0)).toBe(false); // seeded: due at 1 s
    expect(due().expires_at).toBe(new Date(1_000).toISOString());
    expect(claimDue(sqlite, 'job', 'b', 1_000, 500)).toBe(false);
    expect(claimDue(sqlite, 'job', 'b', 1_000, 1_000)).toBe(true);
    expect(claimDue(sqlite, 'job', 'a', 1_000, 1_000)).toBe(false); // already claimed: due at 2 s
    expect(due()).toEqual({ holder: 'b', expires_at: new Date(2_000).toISOString() });
    expect(claimDue(sqlite, 'job', 'a', 100, 1_500)).toBe(false); // shorter interval: pulled in to 1.6 s
    expect(due().expires_at).toBe(new Date(1_600).toISOString());
    expect(claimDue(sqlite, 'job', 'a', 100, 1_600)).toBe(true);
    sqlite.close();
  });
});

describe('startLeaderLease', () => {
  it('two processes on one DB file: only one leads; release hands over within one renew interval', () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'awm-leader-'));
    const first = openDb(join(dir, 'awm.db'));
    const second = openDb(join(dir, 'awm.db'));
    try {
      const events: string[] = [];
      const a = startLeaderLease(first.sqlite, {
        holder: 'a',
        renewMs: 1000,
        onAcquire: () => events.push('a+'),
        onLose: () => events.push('a-'),
      });
      const b = startLeaderLease(second.sqlite, {
        holder: 'b',
        renewMs: 1000,
        onAcquire: () => events.push('b+'),
        onLose: () => events.push('b-'),
      });
      expect(a.isLeader()).toBe(true); // synchronously at start
      expect(b.isLeader()).toBe(false);
      vi.advanceTimersByTime(30_000); // renewals keep a in charge well past one TTL
      expect(a.isLeader()).toBe(true);
      expect(b.isLeader()).toBe(false);
      expect(events).toEqual(['a+']);

      a.release();
      expect(a.isLeader()).toBe(false);
      expect(events).toEqual(['a+', 'a-']);
      vi.advanceTimersByTime(1000);
      expect(b.isLeader()).toBe(true);
      expect(events).toEqual(['a+', 'a-', 'b+']);
      a.release(); // idempotent
      a.tick(); // no-op once released
      expect(a.isLeader()).toBe(false);
      b.release();
      expect(events).toEqual(['a+', 'a-', 'b+', 'b-']);
      expect(first.sqlite.prepare('SELECT count(*) FROM leases').pluck().get()).toBe(0);
    } finally {
      first.sqlite.close();
      second.sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes over an expired lease and the old leader notices it lost it', () => {
    const { sqlite } = openDb(':memory:');
    let t = 0;
    const now = () => t;
    const events: string[] = [];
    const a = startLeaderLease(sqlite, {
      holder: 'a',
      now,
      onAcquire: () => events.push('a+'),
      onLose: () => events.push('a-'),
    });
    const b = startLeaderLease(sqlite, {
      holder: 'b',
      now,
      onAcquire: () => events.push('b+'),
      onLose: () => events.push('b-'),
    });
    t = 14_999;
    b.tick();
    expect(b.isLeader()).toBe(false);
    t = 15_000; // a stalled and did not renew
    b.tick();
    expect(b.isLeader()).toBe(true);
    a.tick();
    expect(a.isLeader()).toBe(false);
    expect(events).toEqual(['a+', 'b+', 'a-']);
    a.release();
    b.release();
    sqlite.close();
  });

  it('a failing renew keeps the leader until its lease expires', () => {
    const { sqlite } = openDb(':memory:');
    let t = 0;
    const onError = vi.fn();
    const a = startLeaderLease(sqlite, { holder: 'a', now: () => t, onAcquire() {}, onLose() {}, onError });
    sqlite.exec('DROP TABLE leases');
    t = 10_000;
    a.tick();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(a.isLeader()).toBe(true);
    t = 15_000;
    a.tick();
    expect(a.isLeader()).toBe(false);
    a.release(); // the DELETE fails too, reported, not thrown
    expect(onError).toHaveBeenCalledTimes(3);
    sqlite.close();
  });
});
