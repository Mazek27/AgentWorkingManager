import type { TaskHandoffHistory } from '@awm/shared';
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

const get = (path: string) => app.request(path, { headers: { host: 'localhost:4000' } });

describe('GET /api/tasks/:id/handoffs', () => {
  it('lists handoffs and claims / releases oldest first with agent names and retro', async () => {
    const a = services.agents.register({ name: 'alice', project: 'demo' }).agent;
    const b = services.agents.register({ name: 'bob', project: 'demo' }).agent;
    const task = services.tasks.create({ projectId: a.projectId, title: 'relay' });
    services.tasks.claim(task.id, a.id);
    services.tasks.update(
      task.id,
      { summary: { changed: 'first', files: ['a.ts'], remaining: '- tests\n- docs' } },
      { agentId: a.id },
    );
    services.tasks.release(task.id, a.id);
    services.tasks.claim(task.id, b.id);
    services.tasks.update(
      task.id,
      { summary: { changed: 'second', files: [], remaining: '', retro: { friction: ['slow ci'] } } },
      { agentId: b.id },
    );

    const res = await get(`/api/tasks/${task.key}/handoffs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TaskHandoffHistory;
    expect(body.handoffs.map((h) => [h.agentName, h.changed, h.remaining])).toEqual([
      ['alice', 'first', '- tests\n- docs'],
      ['bob', 'second', ''],
    ]);
    expect(body.handoffs[0]?.files).toEqual(['a.ts']);
    expect(body.handoffs[0]?.retro).toBeUndefined();
    expect(body.handoffs[1]?.retro).toEqual({ friction: ['slow ci'] });
    expect(body.events.map((e) => [e.type, e.agentName])).toEqual([
      ['claimed', 'alice'],
      ['released', 'alice'],
      ['claimed', 'bob'],
    ]);
  });

  it('is empty for a task without handoffs and 404 for an unknown task', async () => {
    const a = services.agents.register({ name: 'alice', project: 'demo' }).agent;
    const task = services.tasks.create({ projectId: a.projectId, title: 'none' });
    expect(await (await get(`/api/tasks/${task.id}/handoffs`)).json()).toEqual({ handoffs: [], events: [] });
    expect((await get('/api/tasks/nope/handoffs')).status).toBe(404);
  });
});
