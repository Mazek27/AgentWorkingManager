import { TaskTraceSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

describe('GET /api/tasks/:id/trace', () => {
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

  it('returns the timed steps; 404 for an unknown task', async () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 'T', subtasks: ['One'] }, { agentId: agent.id });
    services.subtasks.update(t.subtasks[0]!.id, { status: 'in_progress' }, { agentId: agent.id });

    const res = await get(`/api/tasks/${t.id}/trace`);
    expect(res.status).toBe(200);
    const trace = TaskTraceSchema.parse(await res.json());
    expect(trace.taskId).toBe(t.id);
    expect(trace.nodes).toHaveLength(1);
    expect(trace.nodes[0]).toMatchObject({ kind: 'step', title: 'One', end: null, agentName: 'alice' });

    expect((await get('/api/tasks/nope/trace')).status).toBe(404);
  });
});
