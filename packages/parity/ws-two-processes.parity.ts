// Two server processes on one database: what either one writes reaches the WebSocket clients of both exactly once. No
// golden file (the Node server's own relay order is not recorded); the two sockets are compared with each other.
// Under `scripts/pg-test.mjs` (or with `AWM_DATABASE_URL` set) both processes run on one PostgreSQL database.
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startTarget, type Target, type WsClient } from './harness.js';
import { onPg } from './pg.js';

let a: Target | undefined;
let b: Target | undefined;
beforeAll(async () => {
  // One after the other: the first one creates and migrates the database.
  a = await startTarget();
  b = await startTarget({}, undefined, a.dbPath);
  // Guards the PostgreSQL run against a target that ignores the URL and falls back to the file.
  expect(existsSync(a.dbPath)).toBe(!onPg && !process.env.AWM_DATABASE_URL);
});
afterAll(async () => {
  await b?.dispose();
  await a?.dispose();
});

const listen = async (t: Target): Promise<WsClient> => {
  const ws = await t.ws();
  await ws.waitFor((f) => f.type === 'hello');
  ws.send({ type: 'subscribe', projects: '*', hints: false });
  ws.send({ type: 'ping' });
  await ws.waitFor((f) => f.type === 'pong');
  return ws;
};

/** The events of one project's tasks, without the per-socket frame `seq`, in a comparable order. */
const taskEvents = (ws: WsClient, projectId: string): string[] =>
  ws.frames
    .filter((f) => f.type === 'event' && f.event.projectId === projectId && f.event.type === 'task.changed')
    .map((f) => JSON.stringify(f.event))
    .sort();

it('WebSocket clients of both processes see every event once [ws:event]', async () => {
  const [first, second] = [a as Target, b as Target];
  const onFirst = await listen(first);
  const onSecond = await listen(second);
  const project = (await first.rest('POST', '/api/projects', { name: 'two-processes' })).body as { id: string };

  const ids: string[] = [];
  for (const [i, t] of [first, second, first, second].entries()) {
    const r = await t.rest('POST', '/api/tasks', { projectId: project.id, title: `task ${i}` });
    expect(r.status).toBe(201);
    ids.push((r.body as { id: string }).id);
  }

  const arrived = (ws: WsClient) =>
    ws.waitFor(() => ids.every((id) => taskEvents(ws, project.id).some((e) => JSON.parse(e).taskId === id)));
  await Promise.all([arrived(onFirst), arrived(onSecond)]);
  // Longer than two relay polls, so a second delivery would have arrived.
  await new Promise((r) => setTimeout(r, 1_500));

  for (const ws of [onFirst, onSecond]) {
    const seen = taskEvents(ws, project.id).map((e) => JSON.parse(e).taskId);
    expect(seen.sort()).toEqual([...ids].sort());
  }
  expect(taskEvents(onSecond, project.id)).toEqual(taskEvents(onFirst, project.id));
});
