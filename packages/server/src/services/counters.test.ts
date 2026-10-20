import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const agent = (name: string, project = 'demo') => svc.agents.register({ name, project }).agent;
const task = (projectId: string, title = 'T') => svc.tasks.create({ projectId, title }).id;
const reservationEvents = () => events.filter((e) => e.type === 'reservation.changed');
const activityOf = (projectId: string, prefix = 'reservation.') =>
  svc.activity
    .listForProject(projectId, 200)
    .filter((a) => a.type.startsWith(prefix))
    .reverse();

describe('counters service', () => {
  it('refuses the first reservation without a floor', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    expect(() => svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t })).toThrow(ConflictError);
    expect(svc.counters.list(a.projectId).counters).toEqual([]);
  });

  it('seeds an int counter from the floor and keeps the zero padding', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    const r = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t, floor: '0072' });
    expect(r.reservation.value).toBe('0073');
    expect(r.reused).toBe(false);
    expect(r.superseded).toBeNull();
    expect(r.counter).toMatchObject({ kind: 'int', width: 4, floor: '0072', current: '0073', next: '0074' });
    expect(r.reservation.agent?.id).toBe(a.id);
    expect(r.reservation.taskKey).toBe(svc.tasks.mustGet(t).key);
  });

  it('seeds a semver counter: patch by default, minor on request', () => {
    const a = agent('alice');
    const t1 = task(a.projectId);
    const t2 = task(a.projectId);
    const p = svc.counters.reserve({ agentId: a.id }, { counter: 'plugin-version', taskId: t1, floor: '0.65.0' });
    expect(p.reservation.value).toBe('0.65.1');
    const m = svc.counters.reserve({ agentId: a.id }, { counter: 'plugin-version', taskId: t2, bump: 'minor' });
    // base = highest active (0.65.1), minor bump of it
    expect(m.reservation.value).toBe('0.66.0');
    const b = agent('bob');
    const t3 = task(b.projectId);
    const q = svc.counters.reserve(
      { agentId: b.id },
      { counter: 'other-ver', taskId: t3, floor: '0.65.0', bump: 'minor' },
    );
    expect(q.reservation.value).toBe('0.66.0');
    expect(q.counter.kind).toBe('semver');
  });

  it('rejects a floor that does not fit the counter kind', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    expect(() => svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t, floor: '1.2.3' })).toThrow(
      InvalidInputError,
    );
    expect(() =>
      svc.counters.reserve({ agentId: a.id }, { counter: 'plugin-version', taskId: t, floor: '12' }),
    ).toThrow(InvalidInputError);
    svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t, floor: '0072' });
    expect(() =>
      svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: task(a.projectId), floor: 'x' }),
    ).toThrow(InvalidInputError);
  });

  it('gives two tasks distinct consecutive values; the same task again gets its value back', () => {
    const a = agent('alice');
    const t1 = task(a.projectId);
    const t2 = task(a.projectId);
    const first = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t1, floor: '0072' });
    const second = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t2, floor: '0072' });
    expect([first.reservation.value, second.reservation.value]).toEqual(['0073', '0074']);
    const again = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t1, floor: '0072' });
    expect(again.reused).toBe(true);
    expect(again.reservation.id).toBe(first.reservation.id);
    expect(again.reservation.value).toBe('0073');
    expect(activityOf(a.projectId, 'reservation.created')).toHaveLength(2);
  });

  it('accepts a task key and rejects unknown tasks and agents of another project', () => {
    const a = agent('alice');
    const b = agent('bob', 'elsewhere');
    const t = task(a.projectId);
    const key = svc.tasks.mustGet(t).key!;
    expect(
      svc.counters.reserve({ agentId: a.id }, { counter: 'protocol', taskId: key, floor: '38' }).reservation.value,
    ).toBe('39');
    expect(() => svc.counters.reserve({ agentId: a.id }, { counter: 'protocol', taskId: 'nope', floor: '38' })).toThrow(
      NotFoundError,
    );
    expect(() => svc.counters.reserve({ agentId: b.id }, { counter: 'protocol', taskId: t, floor: '38' })).toThrow(
      ConflictError,
    );
    // a human (no agent) may reserve for any task
    expect(
      svc.counters.reserve(undefined, { counter: 'protocol', taskId: task(a.projectId), floor: '38' }).reservation
        .value,
    ).toBe('40');
  });

  it('supersedes the task value when the floor overtakes it', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    const first = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t, floor: '0072' });
    expect(first.reservation.value).toBe('0073');
    const next = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t, floor: '0073' });
    expect(next.reused).toBe(false);
    expect(next.reservation.value).toBe('0074');
    expect(next.superseded).toMatchObject({
      id: first.reservation.id,
      status: 'released',
      releaseReason: 'superseded',
    });
    const released = activityOf(a.projectId, 'reservation.released');
    expect(released).toHaveLength(1);
    expect(released[0]!.payload).toMatchObject({ value: '0073', reason: 'superseded' });
  });

  it('a lower floor never lowers the counter', () => {
    const a = agent('alice');
    svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: task(a.projectId), floor: '0072' });
    const r = svc.counters.reserve(
      { agentId: a.id },
      { counter: 'migration', taskId: task(a.projectId), floor: '0010' },
    );
    expect(r.reservation.value).toBe('0074');
    expect(r.counter.floor).toBe('0072');
  });

  it('release frees the highest value for the next reserve; release is idempotent; unknown id is 404', () => {
    const a = agent('alice');
    const t1 = task(a.projectId);
    const t2 = task(a.projectId);
    const first = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t1, floor: '0072' });
    const rel = svc.counters.release({ agentId: a.id }, first.reservation.id);
    expect(rel.reservation).toMatchObject({ status: 'released', releaseReason: 'released' });
    expect(rel.reservation.releasedAt).toBeTruthy();
    const again = svc.counters.release({ agentId: a.id }, first.reservation.id);
    expect(again.reservation.releasedAt).toBe(rel.reservation.releasedAt);
    expect(activityOf(a.projectId, 'reservation.released')).toHaveLength(1);
    const second = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t2 });
    expect(second.reservation.value).toBe('0073');
    expect(() => svc.counters.release({ agentId: a.id }, 'missing')).toThrow(NotFoundError);
  });

  it('records activity and emits reservation.changed after commit', () => {
    const a = agent('alice');
    const t = task(a.projectId);
    events.length = 0;
    const r = svc.counters.reserve(
      { agentId: a.id },
      { counter: 'migration', taskId: t, floor: '0072', note: 'schema' },
    );
    expect(reservationEvents()).toHaveLength(1);
    expect(reservationEvents()[0]!.projectId).toBe(a.projectId);
    const created = activityOf(a.projectId, 'reservation.created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ taskId: t, agentId: a.id });
    expect(created[0]!.payload).toMatchObject({ counter: 'migration', value: '0073', note: 'schema' });
    svc.counters.release({ agentId: a.id }, r.reservation.id);
    expect(reservationEvents()).toHaveLength(2);
    // a failed reserve emits nothing
    expect(() => svc.counters.reserve({ agentId: a.id }, { counter: 'newone', taskId: t })).toThrow(ConflictError);
    expect(reservationEvents()).toHaveLength(2);
  });

  it('list: counters sorted by name, active only unless includeReleased', () => {
    const a = agent('alice');
    const t1 = task(a.projectId);
    const t2 = task(a.projectId);
    svc.counters.reserve({ agentId: a.id }, { counter: 'protocol', taskId: t1, floor: '38' });
    const r = svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t1, floor: '0072' });
    svc.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t2 });
    svc.counters.release({ agentId: a.id }, r.reservation.id);

    const active = svc.counters.list(a.projectId);
    expect(active.counters.map((c) => c.name)).toEqual(['migration', 'protocol']);
    expect(active.counters[0]!.reservations.map((x) => x.value)).toEqual(['0074']);
    expect(active.counters[0]).toMatchObject({ current: '0074', next: '0075' });

    const all = svc.counters.list(a.projectId, { includeReleased: true });
    expect(all.counters[0]!.reservations.map((x) => [x.value, x.status])).toEqual([
      ['0074', 'active'],
      ['0073', 'released'],
    ]);

    const only = svc.counters.list(a.projectId, { counter: 'protocol' });
    expect(only.counters.map((c) => c.name)).toEqual(['protocol']);
    expect(svc.counters.list('other-project').counters).toEqual([]);
  });
});

describe('counters: atomicity', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('two server instances on one DB file never hand out the same value', () => {
    dir = mkdtempSync(join(tmpdir(), 'awm-counters-'));
    const file = join(dir, 'awm.db');
    const one = openDb(file);
    const two = openDb(file);
    try {
      const s1 = createServices(one.db, new EventBus());
      const s2 = createServices(two.db, new EventBus());
      const a = s1.agents.register({ name: 'alice', project: 'demo' }).agent;
      const b = s2.agents.register({ name: 'bob', project: 'demo' }).agent;
      const seen: string[] = [];
      for (let i = 0; i < 10; i++) {
        const t1 = s1.tasks.create({ projectId: a.projectId, title: `a${i}` }).id;
        const t2 = s2.tasks.create({ projectId: a.projectId, title: `b${i}` }).id;
        // each instance reads the base inside its own IMMEDIATE transaction, so the floor passed by both is the same stale one
        seen.push(
          s1.counters.reserve({ agentId: a.id }, { counter: 'migration', taskId: t1, floor: '0072' }).reservation.value,
        );
        seen.push(
          s2.counters.reserve({ agentId: b.id }, { counter: 'migration', taskId: t2, floor: '0072' }).reservation.value,
        );
      }
      expect(new Set(seen).size).toBe(20);
      expect(seen[19]).toBe('0092');
      // the partial unique index is the last guard against a duplicate active value
      expect(() =>
        two.sqlite
          .prepare(
            `INSERT INTO number_reservations (id, project_id, counter, value, status, created_at)
             VALUES ('dup', ?, 'migration', '0073', 'active', 'x')`,
          )
          .run(a.projectId),
      ).toThrow(/UNIQUE/);
    } finally {
      one.sqlite.close();
      two.sqlite.close();
    }
  });
});
