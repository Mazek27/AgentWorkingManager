import type { ListReservationsResult, ReleaseReservationResult, ReserveNumberResult } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

let app: Hono;
let services: Services;
let close: () => void;

beforeEach(() => {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  services = createServices(db, bus);
  app = createApp({
    services,
    bus,
    mcp: createMcpHandler(services),
    port: 4000,
    staticDir: '/nonexistent-awm-static-dir',
  });
  close = () => sqlite.close();
});

afterEach(() => close());

const req = (path: string, method: string, body?: unknown, agentId?: string) =>
  app.request(path, {
    method,
    headers: {
      host: 'localhost:4000',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(agentId ? { 'x-awm-agent-id': agentId } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const setup = () => {
  const a = services.agents.register({ name: 'a', project: 'demo' });
  const projectId = a.project.id;
  const t1 = services.tasks.create({ projectId, title: 'one' });
  const t2 = services.tasks.create({ projectId, title: 'two' });
  return { projectId, agent: a.agent.id, t1: t1.id, t2: t2.id };
};

describe('REST counters / reservations', () => {
  it('reserve (as agent and as UI), reuse, list, release', async () => {
    const { projectId, agent, t1, t2 } = setup();
    const base = `/api/projects/${projectId}`;
    const r1 = await req(`${base}/counters/migration/reserve`, 'POST', { taskId: t1, floor: '0072' }, agent);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as ReserveNumberResult;
    expect(b1).toMatchObject({ reused: false, reservation: { value: '0073', agent: { id: agent } } });
    const again = (await (
      await req(`${base}/counters/migration/reserve`, 'POST', { taskId: t1 }, agent)
    ).json()) as ReserveNumberResult;
    expect(again).toMatchObject({ reused: true, reservation: { id: b1.reservation.id } });
    const ui = (await (
      await req(`${base}/counters/migration/reserve`, 'POST', { taskId: t2 })
    ).json()) as ReserveNumberResult;
    expect(ui.reservation).toMatchObject({ value: '0074', agent: null });

    const list = (await (await req(`${base}/counters`, 'GET')).json()) as ListReservationsResult;
    expect(list.counters[0]).toMatchObject({ name: 'migration', floor: '0072' });
    expect(list.counters[0]!.reservations).toHaveLength(2);
    expect(
      ((await (await req(`${base}/counters?counter=other`, 'GET')).json()) as ListReservationsResult).counters,
    ).toEqual([]);

    const rel = await req(`${base}/reservations/${b1.reservation.id}/release`, 'POST', undefined, agent);
    expect(rel.status).toBe(200);
    expect(((await rel.json()) as ReleaseReservationResult).reservation).toMatchObject({
      status: 'released',
      releaseReason: 'released',
    });
    const withReleased = (await (
      await req(`${base}/counters?includeReleased=1`, 'GET')
    ).json()) as ListReservationsResult;
    expect(withReleased.counters[0]!.reservations).toHaveLength(2);
    expect(withReleased.counters[0]!.reservations.some((r) => r.status === 'released')).toBe(true);
  });

  it('400 for a bad counter name, body or floor; 409 without a first floor; 404 for project, task, reservation', async () => {
    const { projectId, t1 } = setup();
    const other = services.agents.register({ name: 'x', project: 'other' });
    const otherTask = services.tasks.create({ projectId: other.project.id, title: 'foreign' });
    const base = `/api/projects/${projectId}`;
    expect((await req(`${base}/counters/Bad%20Name/reserve`, 'POST', { taskId: t1, floor: '1' })).status).toBe(400);
    expect((await req(`${base}/counters/migration/reserve`, 'POST', { floor: '1' })).status).toBe(400);
    expect((await req(`${base}/counters/migration/reserve`, 'POST', { taskId: t1, floor: 'abc' })).status).toBe(400);
    expect((await req(`${base}/counters?counter=Bad%20Name`, 'GET')).status).toBe(400);
    expect((await req(`${base}/counters/migration/reserve`, 'POST', { taskId: t1 })).status).toBe(409);
    expect((await req(`${base}/counters/migration/reserve`, 'POST', { taskId: otherTask.id, floor: '1' })).status).toBe(
      400,
    );
    expect((await req(`${base}/counters/migration/reserve`, 'POST', { taskId: 'nope', floor: '1' })).status).toBe(404);
    expect((await req('/api/projects/nope/counters', 'GET')).status).toBe(404);
    expect((await req(`${base}/reservations/nope/release`, 'POST')).status).toBe(404);

    const foreign = services.counters.reserve(
      { agentId: other.agent.id },
      { counter: 'migration', taskId: otherTask.id, floor: '5' },
    );
    expect((await req(`${base}/reservations/${foreign.reservation.id}/release`, 'POST')).status).toBe(404);
  });
});
