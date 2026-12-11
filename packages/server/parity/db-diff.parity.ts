import { parity, useTarget } from './scenario.js';

const target = useTarget();

// The whole database (every table but the vector / FTS / event-relay ones, see dbdump.ts) after a mixed workflow:
// the rows, activity log included, must equal the Node server's.
parity(
  target,
  ['db:all-tables', 'POST /api/projects', 'POST /api/tasks', 'PATCH /api/tasks/:id'],
  'database rows after a task workflow',
  async (s) => {
    const p = (await s.rest('POST', '/api/projects', { name: 'Parity Db' })).body as { id: string };
    const a = (
      await s.rest('POST', '/api/agents/register', { name: 'db-agent', project: 'Parity Db', role: 'implementer' })
    ).body as {
      agentId: string;
    };
    const t = (
      await s.rest('POST', '/api/tasks', {
        projectId: p.id,
        title: 'Row check',
        subtasks: [{ title: 'one' }, { title: 'two' }],
      })
    ).body as { id: string };
    await s.rest('POST', `/api/tasks/${t.id}/claim`, {}, { headers: { 'x-awm-agent-id': a.agentId } });
    await s.rest('PATCH', `/api/tasks/${t.id}`, { status: 'in_progress', priority: 'p1' });
    await s.rest('POST', `/api/tasks/${t.id}/notes`, { text: 'a note', agentId: a.agentId });
    await s.rest('POST', `/api/tasks/${t.id}/comments`, { body: 'a comment' });
    await s.rest('PATCH', `/api/tasks/${t.id}`, { status: 'done' });
    s.db();
  },
);
