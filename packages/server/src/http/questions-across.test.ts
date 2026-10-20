import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { AUTH_OFF } from '../auth/config.js';
import { openDb } from '../db/index.js';
import { EventBus } from '../events.js';
import { createMcpHandler } from '../mcp/index.js';
import { createServices } from '../services/index.js';

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function setup() {
  const { sqlite, db } = openDb(':memory:');
  const bus = new EventBus();
  const services = createServices(db, bus);
  const mcp = createMcpHandler(services);
  const app = createApp({ services, bus, mcp, port: 4000, staticDir: '/nonexistent-awm-static-dir', auth: AUTH_OFF });
  cleanup.push(async () => {
    await mcp.close();
    sqlite.close();
  });
  const get = async (path: string) => app.request(path, { headers: { host: 'localhost:4000' } });
  return { services, get };
}

type Q = {
  id: string;
  projectId: string;
  projectName: string;
  question: string;
  status: string;
  taskKey: string | null;
  taskTitle: string;
};

describe('GET /api/questions', () => {
  it('lists questions of all projects with projectName, filtered by status, newest first, bounded by limit', async () => {
    const { services, get } = setup();
    const a = services.projects.create({ name: 'alpha' });
    const b = services.projects.create({ name: 'beta' });
    const ta = services.tasks.create({ projectId: a.id, title: 'ta' });
    const tb = services.tasks.create({ projectId: b.id, title: 'tb' });
    const q1 = services.questions.ask(ta.id, { question: 'one' });
    await new Promise((r) => setTimeout(r, 5));
    const q2 = services.questions.ask(tb.id, { question: 'two' });
    await new Promise((r) => setTimeout(r, 5));
    const q3 = services.questions.ask(tb.id, { question: 'three' });
    services.questions.answer(q3.id, { answer: 'yes' });

    const open = (await (await get('/api/questions?status=open')).json()) as Q[];
    expect(open.map((q) => q.id)).toEqual([q2.id, q1.id]);
    expect(open.map((q) => q.projectName)).toEqual(['beta', 'alpha']);
    // The Inbox's task title index rides along with each row.
    expect(open.map((q) => q.taskTitle)).toEqual(['tb', 'ta']);
    expect(open.map((q) => q.taskKey)).toEqual([tb.key ?? null, ta.key ?? null]);
    expect(open[0]!.taskKey).toMatch(/-\d+$/);

    const dflt = (await (await get('/api/questions')).json()) as Q[];
    expect(dflt.map((q) => q.id)).toEqual([q2.id, q1.id]);

    const answered = (await (await get('/api/questions?status=answered')).json()) as Q[];
    expect(answered.map((q) => q.id)).toEqual([q3.id]);
    expect(answered[0]!.status).toBe('answered');

    const limited = (await (await get('/api/questions?status=open&limit=1')).json()) as Q[];
    expect(limited.map((q) => q.id)).toEqual([q2.id]);

    expect((await get('/api/questions?status=cancelled')).status).toBe(400);
    expect((await get('/api/questions?limit=501')).status).toBe(400);
  });

  it('leaves out questions of deleted tasks', async () => {
    const { services, get } = setup();
    const p = services.projects.create({ name: 'alpha' });
    const t = services.tasks.create({ projectId: p.id, title: 't' });
    services.questions.ask(t.id, { question: 'gone?' });
    services.tasks.delete(t.id);
    expect(await (await get('/api/questions?status=open')).json()).toEqual([]);
  });
});
