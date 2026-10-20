import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerEvent } from '@awm/shared';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { openDb } from './db/index.js';
import {
  attachOutbox,
  cliBus,
  eventRelayEnabled,
  insertServerEvent,
  pruneServerEvents,
  startEventRelay,
} from './event-relay.js';
import { EventBus } from './events.js';

const ev = { type: 'task.updated', projectId: 'p1', taskId: 't1' } as unknown as ServerEvent;

describe('eventRelayEnabled', () => {
  it('is on unless AWM_EVENT_RELAY is off', () => {
    expect(eventRelayEnabled({})).toBe(true);
    expect(eventRelayEnabled({ AWM_EVENT_RELAY: 'on' })).toBe(true);
    expect(eventRelayEnabled({ AWM_EVENT_RELAY: ' OFF ' })).toBe(false);
  });
});

describe('outbox', () => {
  it('emit inserts a row with origin, project and payload', () => {
    const { sqlite } = openDb(':memory:');
    const bus = new EventBus();
    attachOutbox(bus, sqlite, 'host:1:abc');
    bus.emit(ev);
    const rows = sqlite.prepare('SELECT * FROM server_events').all() as Record<string, string>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ project_id: 'p1', origin: 'host:1:abc' });
    expect(JSON.parse(rows[0]!.payload!)).toEqual(ev);
    expect(Number.isNaN(Date.parse(rows[0]!.created_at!))).toBe(false);
  });

  it('detach stops inserting', () => {
    const { sqlite } = openDb(':memory:');
    const bus = new EventBus();
    const detach = attachOutbox(bus, sqlite, 'o');
    detach();
    bus.emit(ev);
    expect(sqlite.prepare('SELECT count(*) AS n FROM server_events').get()).toEqual({ n: 0 });
  });

  it('a failing outbox does not throw and listeners still run', () => {
    const bus = new EventBus();
    const seen = vi.fn();
    bus.subscribe(seen);
    bus.setOutbox(() => {
      throw new Error('boom');
    });
    expect(() => bus.emit(ev)).not.toThrow();
    expect(seen).toHaveBeenCalledOnce();
    const closed = new Database(':memory:');
    closed.close();
    const bus2 = new EventBus();
    bus2.setOutbox((e) => insertServerEvent(closed, e, 'o'));
    expect(() => bus2.emit(ev)).not.toThrow();
  });

  it('relay reaches only relayed listeners and never the outbox', () => {
    const bus = new EventBus();
    const local = vi.fn();
    const relayed = vi.fn();
    const sink = vi.fn();
    bus.subscribe(local);
    bus.subscribe(relayed, { relayed: true });
    bus.setOutbox(sink);
    bus.relay(ev);
    expect(local).not.toHaveBeenCalled();
    expect(relayed).toHaveBeenCalledOnce();
    expect(sink).not.toHaveBeenCalled();
    bus.emit(ev);
    expect(local).toHaveBeenCalledOnce();
    expect(relayed).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledOnce();
  });

  it('cliBus attaches the outbox unless the relay is off', () => {
    const { sqlite } = openDb(':memory:');
    cliBus(sqlite, {}).emit(ev);
    cliBus(sqlite, { AWM_EVENT_RELAY: 'off' }).emit(ev);
    expect(sqlite.prepare('SELECT count(*) AS n FROM server_events').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT origin FROM server_events').get()).toMatchObject({
      origin: expect.stringMatching(/^cli:/),
    });
  });
});

describe('startEventRelay', () => {
  const ev2: ServerEvent = { type: 'task.changed', projectId: 'p1', taskId: 't2' };
  /** Two connections on one file DB: `writer` stands in for another process (its commits bump data_version). */
  function twoHandles() {
    const dir = mkdtempSync(join(tmpdir(), 'awm-relay-'));
    const path = join(dir, 'awm.db');
    const { sqlite } = openDb(path);
    const writer = new Database(path);
    return {
      sqlite,
      writer,
      cleanup() {
        writer.close();
        sqlite.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it('starts at max(seq), relays other origins once, skips its own rows and never re-inserts', () => {
    const h = twoHandles();
    try {
      insertServerEvent(h.writer, ev, 'other'); // history before start: not replayed
      const bus = new EventBus();
      attachOutbox(bus, h.sqlite, 'self');
      const seen = vi.fn();
      bus.subscribe(seen, { relayed: true });
      const relay = startEventRelay(bus, h.sqlite, { origin: 'self', pollMs: 60_000 });
      expect(relay.poll()).toBe(0);
      insertServerEvent(h.writer, ev2, 'other');
      insertServerEvent(h.writer, ev, 'self');
      expect(relay.poll()).toBe(1);
      expect(seen).toHaveBeenCalledExactlyOnceWith(ev2);
      expect(relay.poll()).toBe(0);
      expect(h.sqlite.prepare('SELECT count(*) AS n FROM server_events').get()).toEqual({ n: 3 });
      relay.stop();
    } finally {
      h.cleanup();
    }
  });

  it('skips the query while data_version is unchanged', () => {
    const h = twoHandles();
    try {
      const prepare = vi.spyOn(h.sqlite, 'prepare');
      const relay = startEventRelay(new EventBus(), h.sqlite, { origin: 'self', pollMs: 60_000 });
      relay.poll(); // the first tick queries unconditionally
      const select = prepare.mock.results.at(-1)?.value as Database.Statement;
      const all = vi.spyOn(select, 'all');
      relay.poll();
      relay.poll();
      expect(all).not.toHaveBeenCalled();
      insertServerEvent(h.writer, ev, 'other');
      relay.poll();
      expect(all).toHaveBeenCalledOnce();
      relay.stop();
    } finally {
      h.cleanup();
    }
  });

  it('skips invalid payloads without throwing', () => {
    const h = twoHandles();
    try {
      const bus = new EventBus();
      const seen = vi.fn();
      bus.subscribe(seen, { relayed: true });
      const relay = startEventRelay(bus, h.sqlite, { origin: 'self', pollMs: 60_000 });
      const ins = h.writer.prepare(
        'INSERT INTO server_events (project_id, origin, payload, created_at) VALUES (?, ?, ?, ?)',
      );
      ins.run(null, 'other', '{not json', new Date().toISOString());
      ins.run(null, 'other', '{"type":"nope"}', new Date().toISOString());
      insertServerEvent(h.writer, ev2, 'other');
      expect(relay.poll()).toBe(1);
      expect(seen).toHaveBeenCalledExactlyOnceWith(ev2);
      relay.stop();
    } finally {
      h.cleanup();
    }
  });

  it('prunes rows past the retention only when leader, at most once per pruneEveryMs', () => {
    const { sqlite } = openDb(':memory:');
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    insertServerEvent(sqlite, ev, 'o', t0 - 6 * 60_000);
    insertServerEvent(sqlite, ev, 'o', t0 - 60_000);
    const count = () => (sqlite.prepare('SELECT count(*) AS n FROM server_events').get() as { n: number }).n;
    let leader = false;
    let now = t0;
    const relay = startEventRelay(new EventBus(), sqlite, {
      origin: 'self',
      pollMs: 60_000,
      isLeader: () => leader,
      now: () => now,
    });
    relay.poll();
    expect(count()).toBe(2);
    leader = true;
    relay.poll();
    expect(count()).toBe(1);
    insertServerEvent(sqlite, ev, 'o', t0 - 10 * 60_000);
    now = t0 + 30_000;
    relay.poll(); // within pruneEveryMs: no prune
    expect(count()).toBe(2);
    now = t0 + 60_000;
    relay.poll(); // cutoff t0 - 4 min: the 10-min-old row goes, the 1-min-old one stays
    expect(count()).toBe(1);
    relay.stop();
  });

  it('pruneServerEvents returns the number of deleted rows', () => {
    const { sqlite } = openDb(':memory:');
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    insertServerEvent(sqlite, ev, 'o', t0 - 6 * 60_000);
    insertServerEvent(sqlite, ev, 'o', t0);
    expect(pruneServerEvents(sqlite, 5 * 60_000, t0)).toBe(1);
  });

  it('stop() clears the timer', () => {
    vi.useFakeTimers();
    try {
      const { sqlite } = openDb(':memory:');
      const pragma = vi.spyOn(sqlite, 'pragma');
      const relay = startEventRelay(new EventBus(), sqlite, { origin: 'self', pollMs: 500 });
      vi.advanceTimersByTime(1_000);
      expect(pragma).toHaveBeenCalledTimes(2);
      relay.stop();
      vi.advanceTimersByTime(5_000);
      expect(pragma).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
