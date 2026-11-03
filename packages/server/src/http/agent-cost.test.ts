import { AgentCostSchema } from '@awm/shared';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices, type Services } from '../services/index.js';

describe('GET /api/agents/effort', () => {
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

  it('lists the measured effort of each agent (and is not shadowed by /api/agents/:id)', async () => {
    const { agent, project } = services.agents.register({ name: 'alice', project: 'demo' });
    const t = services.tasks.create({ projectId: project.id, title: 'T', subtasks: ['One'] }, { agentId: agent.id });
    services.subtasks.update(
      t.subtasks[0]!.id,
      { effort: { seconds: 30, inputTokens: 10, outputTokens: 1_000_000, model: 'claude-opus-4-5' } },
      { agentId: agent.id },
    );
    const res = await app.request('/api/agents/effort', { headers: { host: 'localhost:4000' } });
    expect(res.status).toBe(200);
    const rows = AgentCostSchema.array().parse(await res.json());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ agentId: agent.id, projectId: project.id, entries: 1, seconds: 30 });
    expect(rows[0]!.costUsd).toBeGreaterThan(0);
  });
});
