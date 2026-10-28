import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

let closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers) close();
  closers = [];
});

const MISMATCH =
  'Agent belongs to another project: the task is in project "demo"; call register_agent with project "demo" and pass that agentId';

describe('REST project scoping of agent writes (CONTRACT "Project scoping of agent writes")', () => {
  it('409 with the MCP text for an agent of another project, nothing written; own agent and UI pass', async () => {
    const { sqlite, db } = openDb(':memory:');
    const services = createServices(db, new EventBus());
    const app = createApp({
      services,
      bus: new EventBus(),
      mcp: createMcpHandler(services),
      port: 4000,
      staticDir: '/nonexistent-awm-static-dir',
    });
    closers.push(() => sqlite.close());
    const owner = services.agents.register({ name: 'owner', project: 'demo' });
    const stranger = services.agents.register({ name: 'stranger', project: 'elsewhere' });
    const task = services.tasks.create({ projectId: owner.project.id, title: 'T', subtasks: ['a'], criteria: ['c'] });
    const subtaskId = task.subtasks[0]!.id;

    const send = (method: string, path: string, body: unknown, agentId?: string) =>
      app.request(path, {
        method,
        headers: {
          host: 'localhost:4000',
          'content-type': 'application/json',
          ...(agentId ? { 'x-awm-agent-id': agentId } : {}),
        },
        body: JSON.stringify(body),
      });

    const writes: Array<[string, string, unknown]> = [
      ['PATCH', `/api/tasks/${task.id}`, { title: 'hijacked' }],
      ['PATCH', `/api/subtasks/${subtaskId}`, { status: 'done' }],
      ['POST', `/api/tasks/${task.id}/notes`, { text: 'cross' }],
      ['POST', `/api/tasks/${task.id}/comments`, { body: 'cross' }],
      ['POST', `/api/tasks/${task.id}/documents`, { title: 'd', body: 'x' }],
    ];
    for (const [method, path, body] of writes) {
      const res = await send(method, path, body, stranger.agent.id);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe(MISMATCH);
    }

    const after = services.tasks.get(task.id)!;
    expect(after.title).toBe('T');
    expect(after.subtasks[0]!.status).toBe('todo');
    expect(after.noteEntries ?? []).toHaveLength(0);

    // Reads stay open; the task's own agent and the UI (no header) still write.
    const read = await app.request(`/api/tasks/${task.id}`, {
      headers: { host: 'localhost:4000', 'x-awm-agent-id': stranger.agent.id },
    });
    expect(read.status).toBe(200);
    expect((await send('PATCH', `/api/tasks/${task.id}`, { title: 'own' }, owner.agent.id)).status).toBe(200);
    expect((await send('PATCH', `/api/tasks/${task.id}`, { title: 'ui' })).status).toBe(200);
  });
});
