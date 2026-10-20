import type { ServerEvent } from '@awm/shared';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { openDb } from './db/index.js';
import { attachOutbox, cliBus, eventRelayEnabled, insertServerEvent } from './event-relay.js';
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
