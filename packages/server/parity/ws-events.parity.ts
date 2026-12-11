import { expect } from 'vitest';
import type { ApiResult, WsClient } from './harness.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget({ AWM_WEBHOOK_ALLOW_PRIVATE: '1' });

const hello = async (ws: WsClient) => ws.waitFor((f) => f.type === 'hello');
const pong = async (ws: WsClient) => {
  const n = ws.frames.filter((f) => f.type === 'pong').length;
  ws.send({ type: 'ping' });
  await ws.waitFor((f) => f.type === 'pong' && ws.frames.filter((x) => x.type === 'pong').indexOf(f) === n);
};
const evt = (ws: WsClient, type: string, projectId?: string) =>
  ws.waitFor(
    (f) => f.type === 'event' && f.event.type === type && (projectId === undefined || f.event.projectId === projectId),
  );
/** The `event` payloads of `type` received so far (frames carry `seq`, which is not part of the contract output). */
const events = (ws: WsClient, type: string) =>
  ws.frames.filter((f) => f.type === 'event' && f.event.type === type).map((f) => f.event);

parity(
  target,
  ['ws:hello', 'ws:subscribe', 'ws:event', 'GET /api/ws'],
  'subscribe all then project and task events',
  async (s) => {
    const ws = await s.ws();
    s.record('hello', await hello(ws));
    ws.send({ type: 'subscribe', projects: '*', hints: false });
    const p = await s.rest('POST', '/api/projects', { name: 'ws-events-1' });
    const pid = (p.body as { id: string }).id;
    s.record('project.changed', (await evt(ws, 'project.changed', pid)).event);
    const t = await s.rest('POST', '/api/tasks', { projectId: pid, title: 'live task' });
    const tid = (t.body as { id: string }).id;
    s.record('task.changed', (await evt(ws, 'task.changed', pid)).event);
    await s.rest('PATCH', `/api/tasks/${tid}`, { status: 'in_progress' });
    await ws.waitFor((f) => f.type === 'event' && f.event.type === 'task.changed' && f.event.status === 'in_progress');
    s.record(
      'task.changed (status change)',
      events(ws, 'task.changed').filter((e) => e.status === 'in_progress'),
    );
    // seq is a monotonic cursor: strictly increasing across the delivered events.
    const seqs = ws.frames.filter((f) => f.type === 'event').map((f) => f.seq as number);
    expect(seqs.every((v, i) => i === 0 || v > (seqs[i - 1] as number))).toBe(true);
    s.record('seq increasing', true);
    ws.close();
  },
);

parity(target, ['ws:subscribe', 'ws:event'], 'project filter excludes other projects', async (s) => {
  const a = (await s.rest('POST', '/api/projects', { name: 'ws-filter-a' })).body as { id: string };
  const b = (await s.rest('POST', '/api/projects', { name: 'ws-filter-b' })).body as { id: string };
  const ws = await s.ws();
  await hello(ws);
  ws.send({ type: 'subscribe', projects: [a.id], hints: false });
  await s.rest('POST', '/api/tasks', { projectId: b.id, title: 'other project task' });
  await s.rest('POST', '/api/tasks', { projectId: a.id, title: 'own project task' });
  await evt(ws, 'task.changed', a.id);
  await pong(ws);
  s.record(
    'task.changed events',
    events(ws, 'task.changed').map((e) => ({ type: e.type, projectId: e.projectId })),
  );
  // Only agent.changed / project.changed may cross the filter.
  const foreign = ws.frames.filter(
    (f) =>
      f.type === 'event' && f.event.projectId === b.id && !['agent.changed', 'project.changed'].includes(f.event.type),
  );
  s.record('foreign events', foreign.length);
  // A later subscribe only changes the filter, no replay.
  ws.send({ type: 'subscribe', projects: [b.id], hints: false });
  await pong(ws);
  s.record('task.changed after resubscribe', events(ws, 'task.changed').length);
  ws.close();
});

parity(target, ['ws:subscribe', 'ws:event'], 'hints reach only sockets that asked for them', async (s) => {
  const pid = ((await s.rest('POST', '/api/projects', { name: 'ws-hints' })).body as { id: string }).id;
  const tid = ((await s.rest('POST', '/api/tasks', { projectId: pid, title: 'hinted' })).body as { id: string }).id;
  const withHints = await s.ws();
  const without = await s.ws();
  await hello(withHints);
  await hello(without);
  withHints.send({ type: 'subscribe', projects: [], hints: true });
  without.send({ type: 'subscribe', projects: [], hints: false });
  await s.rest('PATCH', `/api/tasks/${tid}`, { status: 'in_progress' });
  const f = await withHints.waitFor(
    (x) => x.type === 'event' && x.event.type === 'activity.added' && x.event.activity?.type === 'task.status_changed',
  );
  await pong(without);
  s.record('hinted activity.added', f.event);
  s.record('activity.added at the socket without hints', events(without, 'activity.added').length);
  withHints.close();
  without.close();
});

type Trigger = [type: string, run: (s: any, ctx: { pid: string; tid: string }) => Promise<ApiResult>];

parity(target, ['ws:event', 'ws:subscribe'], 'every triggerable event type is delivered', async (s) => {
  const pid = ((await s.rest('POST', '/api/projects', { name: 'ws-types' })).body as { id: string }).id;
  const tid = ((await s.rest('POST', '/api/tasks', { projectId: pid, title: 'types task' })).body as { id: string }).id;
  const ws = await s.ws();
  await hello(ws);
  ws.send({ type: 'subscribe', projects: '*', hints: false });
  const reg = await s.rest('POST', '/api/agents/register', { name: 'ws-agent', project: 'ws-types' });
  s.record('agent.changed', (await evt(ws, 'agent.changed')).event);
  const agentHeader = { 'x-awm-agent-id': (reg.body as { agentId: string }).agentId };
  const post = (path: string, body?: unknown) => s.rest('POST', path, body);
  const triggers: Trigger[] = [
    ['subtask.changed', () => post(`/api/tasks/${tid}/subtasks`, { titles: ['sub'] })],
    ['message.changed', () => post('/api/messages', { projectId: pid, text: 'hello board' })],
    [
      'template.changed',
      () =>
        post(`/api/projects/${pid}/templates`, { name: 'tpl', title: 'Template title', subtasks: [{ title: 'step' }] }),
    ],
    ['milestone.changed', () => post(`/api/projects/${pid}/milestones`, { name: 'm1' })],
    ['label.changed', () => post(`/api/projects/${pid}/labels`, { name: 'lbl' })],
    ['app_type.changed', () => post(`/api/projects/${pid}/app-types`, { name: 'app' })],
    ['field.changed', () => post(`/api/projects/${pid}/fields`, { name: 'fld', type: 'text' })],
    ['view.changed', () => post(`/api/projects/${pid}/views`, { name: 'v1', tab: 'board', query: {} })],
    [
      'webhook.changed',
      () =>
        post(`/api/projects/${pid}/webhooks`, { name: 'hook', url: 'http://127.0.0.1:9/x', events: ['task.created'] }),
    ],
    [
      'schedule.changed',
      () => post(`/api/projects/${pid}/schedules`, { name: 'sch', cron: '0 0 * * *', title: 'recurring' }),
    ],
    ['decision.changed', () => post(`/api/projects/${pid}/decisions`, { title: 'dec', decision: 'because' })],
    ['watchers.changed', () => s.rest('PUT', `/api/tasks/${tid}/watch`)],
    ['comment.changed', () => post(`/api/tasks/${tid}/comments`, { body: 'a comment' })],
    ['lease.changed', () => s.rest('POST', `/api/projects/${pid}/leases/deploy/acquire`, {}, { headers: agentHeader })],
    [
      'reservation.changed',
      () =>
        s.rest(
          'POST',
          `/api/projects/${pid}/counters/migration/reserve`,
          { taskId: tid, floor: '1' },
          { headers: agentHeader },
        ),
    ],
  ];
  const seen: string[] = [];
  for (const [type, run] of triggers) {
    const r = await run(s, { pid, tid });
    expect(r.status, `${type}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
    const f = await evt(ws, type);
    seen.push(type);
    s.record(type, f.event);
  }
  s.record('types seen', seen);
  ws.close();
});

parity(target, ['ws:event', 'ws:subscribe'], 'question and tool call events are delivered', async (s) => {
  const pid = ((await s.rest('POST', '/api/projects', { name: 'ws-types-2' })).body as { id: string }).id;
  await s.rest('PATCH', `/api/projects/${pid}`, { toolTrace: true });
  const tid = ((await s.rest('POST', '/api/tasks', { projectId: pid, title: 'asked task' })).body as { id: string }).id;
  const reg = await s.rest('POST', '/api/agents/register', { name: 'ws-agent-2', project: 'ws-types-2' });
  const agentId = (reg.body as { agentId: string }).agentId;
  const ws = await s.ws();
  await hello(ws);
  ws.send({ type: 'subscribe', projects: '*', hints: false });
  await s.tool('ask_human', { agentId, taskId: tid, question: 'Which colour?' });
  s.record('question.changed', (await evt(ws, 'question.changed', pid)).event);
  const calls = await s.rest(
    'POST',
    `/api/agents/${agentId}/tool-calls`,
    { calls: [{ tool: 'Read', summary: 'a file', ms: 5, status: 'ok', at: '2026-01-01T00:00:00.000Z' }] },
    { headers: { 'x-awm-agent-id': agentId } },
  );
  expect(calls.status).toBe(200);
  s.record('agent.tool_calls', (await evt(ws, 'agent.tool_calls')).event);
  ws.close();
});
