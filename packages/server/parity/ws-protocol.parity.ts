import { expect } from 'vitest';
import type { WsClient } from './harness.js';
import { parity, useTarget } from './scenario.js';

const target = useTarget();
// serverVersion is the build's own number, not part of the wire contract.
const opts = { volatile: ['serverVersion'] };

const hello = (ws: WsClient) => ws.waitFor((f) => f.type === 'hello');
/** The n-th (1-based) received frame of `type`. */
const nth = (ws: WsClient, type: string, n: number) =>
  ws.waitFor((f) => f.type === type && ws.frames.filter((x) => x.type === type).indexOf(f) === n - 1);
const res = (ws: WsClient, id: string) => ws.waitFor((f) => f.type === 'res' && f.id === id);

parity(
  target,
  ['ws:hello', 'ws:ping', 'ws:pong', 'GET /api/ws'],
  'hello fields and ping pong',
  async (s) => {
    const ws = await s.ws();
    const h = await hello(ws);
    s.record('hello', h);
    expect(h.v).toBe(1);
    expect(typeof h.instanceId).toBe('string');
    expect(Number.isInteger(h.seq)).toBe(true);
    ws.send({ type: 'ping' });
    s.record('pong 1', await nth(ws, 'pong', 1));
    ws.send({ type: 'ping' });
    s.record('pong 2', await nth(ws, 'pong', 2));
    // Nothing is delivered before the first subscribe: a write is not seen.
    const pid = ((await s.rest('POST', '/api/projects', { name: 'ws-proto-quiet' })).body as { id: string }).id;
    ws.send({ type: 'ping' });
    await nth(ws, 'pong', 3);
    s.record('events before subscribe', ws.frames.filter((f) => f.type === 'event').length);
    // The first subscribe replays what happened since hello, through the filter.
    ws.send({ type: 'subscribe', projects: [pid], hints: false });
    await ws.waitFor((f) => f.type === 'event' && f.event.type === 'project.changed' && f.event.projectId === pid);
    ws.send({ type: 'ping' });
    await nth(ws, 'pong', 4);
    s.record(
      'replayed on first subscribe',
      ws.frames.filter((f) => f.type === 'event').map((f) => f.event),
    );
    ws.close();
  },
  opts,
);

parity(
  target,
  ['ws:error', 'ws:ping', 'ws:pong'],
  'invalid frames get an error and the socket stays open',
  async (s) => {
    const ws = await s.ws();
    await hello(ws);
    let n = 0;
    const bad = async (label: string, send: () => void) => {
      send();
      const f = await nth(ws, 'error', ++n);
      // The message text of a schema failure is the validator's own; the code is the contract.
      s.record(label, { type: f.type, code: f.code });
    };
    await bad('not json', () => ws.socket.send('{nope'));
    await bad('unknown type', () => ws.send({ type: 'nope' }));
    await bad('subscribe without projects', () => ws.send({ type: 'subscribe', hints: true }));
    await bad('resume with a negative seq', () => ws.send({ type: 'resume', instanceId: 'x', seq: -1 }));
    await bad('binary frame', () => ws.socket.send(Buffer.from([1, 2, 3, 4])));
    await bad('oversize frame', () => ws.socket.send(`{"type":"ping","pad":"${'x'.repeat(65_537)}"}`));
    await bad('req without id', () => ws.send({ type: 'req', method: 'GET', path: '/api/health' }));
    await bad('req with a path over 2048 chars', () =>
      ws.send({ type: 'req', id: 'long', method: 'GET', path: `/api/${'a'.repeat(2050)}` }),
    );
    // The socket is still usable.
    ws.send({ type: 'ping' });
    s.record('pong after errors', await nth(ws, 'pong', 1));
    expect(ws.socket.readyState).toBe(1);
    ws.close();
  },
  opts,
);

parity(
  target,
  ['ws:resume', 'ws:resync', 'ws:subscribe', 'ws:error', 'ws:event'],
  'resume replays missed events or resyncs',
  async (s) => {
    const pid = ((await s.rest('POST', '/api/projects', { name: 'ws-proto-resume' })).body as { id: string }).id;
    const first = await s.ws();
    const h = await hello(first);
    first.close();
    await first.closed;
    // Written while no socket is open.
    await s.rest('POST', '/api/tasks', { projectId: pid, title: 'missed while away' });

    // Same instance, the old cursor: the buffered events come after the subscribe.
    const again = await s.ws();
    await hello(again);
    again.send({ type: 'resume', instanceId: h.instanceId, seq: h.seq });
    again.send({ type: 'subscribe', projects: [pid], hints: false });
    await again.waitFor((f) => f.type === 'event' && f.event.type === 'task.changed' && f.event.projectId === pid);
    again.send({ type: 'ping' });
    await nth(again, 'pong', 1);
    s.record('no resync', again.frames.filter((f) => f.type === 'resync').length);
    s.record(
      'replayed task events',
      again.frames.filter((f) => f.type === 'event' && f.event.type === 'task.changed').map((f) => f.event),
    );

    // resume after the first subscribe is refused (the socket stays open).
    again.send({ type: 'resume', instanceId: h.instanceId, seq: h.seq });
    const err = await nth(again, 'error', 1);
    s.record('resume after subscribe', { code: err.code });

    // Another instance (the other colour after a deploy) -> resync.
    const other = await s.ws();
    await hello(other);
    other.send({ type: 'resume', instanceId: 'some-other-instance', seq: 5 });
    s.record('other instance', await nth(other, 'resync', 1));

    // A cursor ahead of the server -> resync as well.
    const ahead = await s.ws();
    const ah = await hello(ahead);
    ahead.send({ type: 'resume', instanceId: ah.instanceId, seq: 2_000_000_000 });
    s.record('seq ahead of the server', await nth(ahead, 'resync', 1));

    // resume at the current cursor: nothing to replay, no resync.
    const current = await s.ws();
    const ch = await hello(current);
    current.send({ type: 'resume', instanceId: ch.instanceId, seq: ch.seq });
    current.send({ type: 'ping' });
    await nth(current, 'pong', 1);
    s.record('resume at the current cursor', current.frames.filter((f) => f.type === 'resync').length);
    for (const w of [again, other, ahead, current]) w.close();
  },
  opts,
);

parity(
  target,
  ['ws:req', 'ws:res'],
  'reads over the socket answer like REST',
  async (s) => {
    const p = await s.rest('POST', '/api/projects', { name: 'ws-proto-reads' });
    const pid = (p.body as { id: string }).id;
    const ws = await s.ws();
    const h = await hello(ws);
    s.record('features', h.features);
    const ask = async (id: string, msg: Record<string, unknown>) => {
      ws.send({ type: 'req', id, ...msg });
      const r = await res(ws, id);
      s.record(`req ${id}`, { msg, res: { id: r.id, status: r.status, headers: r.headers, body: r.body } });
      return r;
    };
    const ok = await ask('ok', { method: 'GET', path: `/api/projects/${pid}` });
    expect(ok.status).toBe(200);
    // The same read over REST gives the same body.
    const rest = await s.rest('GET', `/api/projects/${pid}`);
    expect(ok.body).toEqual(rest.body);
    await ask('ok-query', { method: 'GET', path: `/api/projects/${pid}/tasks?limit=5` });
    await ask('lowercase', { method: 'get', path: `/api/projects/${pid}` });
    await ask('accept', { method: 'GET', path: `/api/projects/${pid}`, headers: { accept: 'application/json' } });
    await ask('if-none-match', {
      method: 'GET',
      path: `/api/projects/${pid}`,
      headers: { 'if-none-match': '"nothing"', 'x-dropped': 'yes' },
    });
    await ask('missing', { method: 'GET', path: '/api/projects/doesnotexist1' });
    await ask('unknown route', { method: 'GET', path: '/api/definitely-not-a-route' });
    await ask('invalid query', { method: 'GET', path: `/api/projects/${pid}/tasks?limit=zero` });
    await ask('post', { method: 'POST', path: '/api/projects' });
    await ask('delete', { method: 'DELETE', path: `/api/projects/${pid}` });
    await ask('outside api', { method: 'GET', path: '/health' });
    await ask('dotdot escape', { method: 'GET', path: '/api/../health' });
    await ask('hash', { method: 'GET', path: `/api/projects/${pid}#x` });
    await ask('backslash', { method: 'GET', path: '/api/projects\\x' });
    await ask('ws not served', { method: 'GET', path: '/api/ws' });
    await ask('push not served', { method: 'GET', path: '/api/push/vapid-key' });
    await ask('task export not served', { method: 'GET', path: `/api/projects/${pid}/export/tasks?format=json` });
    await ask('markdown export is not JSON', { method: 'GET', path: `/api/projects/${pid}/export?format=md` });
    await ask('json export', { method: 'GET', path: `/api/projects/${pid}/export` });
    // Replies are matched by id, whatever the order: ids in flight at once.
    ws.send({ type: 'req', id: 'a', method: 'GET', path: '/api/projects' });
    ws.send({ type: 'req', id: 'b', method: 'GET', path: '/api/health' });
    const [a, b] = await Promise.all([res(ws, 'a'), res(ws, 'b')]);
    s.record('two in flight', { a: a.status, b: b.status });
    ws.close();
  },
  opts,
);
