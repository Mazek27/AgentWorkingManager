import { describe, expect, it } from 'vitest';
import type { CliContext } from '../cli/client.js';
import { createWorkerApi, httpStatus } from './api.js';

interface Sent {
  method: string;
  path: string;
  agent: string | null;
  auth: string | null;
  body: unknown;
}

function client(respond: (s: Sent) => Response = () => new Response('{}', { status: 200 })) {
  const sent: Sent[] = [];
  const ctx: CliContext = {
    fetch: async (url, init = {}) => {
      const u = new URL(url);
      const headers = new Headers(init.headers);
      const s: Sent = {
        method: init.method ?? 'GET',
        path: u.pathname + u.search,
        agent: headers.get('x-awm-agent-id'),
        auth: headers.get('authorization'),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      sent.push(s);
      return respond(s);
    },
    cwd: '/w',
    // An agent id in the environment must never leak into the worker's requests.
    env: { AWM_HOME: '/nonexistent-awm-home', AWM_AGENT_ID: 'leaked', AWM_TOKEN: 'tok' },
    stdout: () => {},
    stderr: () => {},
    readStdin: async () => '',
  };
  return { api: createWorkerApi(ctx, { url: 'http://awm.test/' }), sent };
}

describe('createWorkerApi', () => {
  it('sends the slot agent header on agent routes and none on human reads / the review-gate PATCH', async () => {
    const { api, sent } = client();
    await api.claim('A1', 'T1');
    await api.startRun('A2', { taskId: 'T1', branch: 'awm/T1' });
    await api.updateRun('A2', 'R1', { phase: 'agent' });
    await api.stopped('A1', 'x'.repeat(600));
    await api.stopAck('A1', ['T1']);
    await api.release('A1', 'T1', 'bye');
    await api.listTasks('P1', 'L1');
    await api.setReviewGate('P1');
    await api.register({ project: 'P1', host: 'h', slot: 1, version: '1' });
    expect(sent.map((s) => [s.method, s.path, s.agent])).toEqual([
      ['POST', '/api/tasks/T1/claim', 'A1'],
      ['POST', '/api/workers/A2/runs', 'A2'],
      ['PATCH', '/api/worker-runs/R1', 'A2'],
      ['POST', '/api/workers/A1/stopped', 'A1'],
      ['POST', '/api/agents/A1/stop-ack', 'A1'],
      ['POST', '/api/tasks/T1/release', 'A1'],
      ['GET', '/api/projects/P1/tasks?label=L1&status=todo,in_progress', null],
      ['PATCH', '/api/projects/P1', null],
      ['POST', '/api/workers/register', null],
    ]);
    expect((sent[3]!.body as { reason: string }).reason).toHaveLength(500);
    expect(sent[7]!.body).toEqual({ reviewRequired: true });
    expect(sent.every((s) => s.auth === 'Bearer tok')).toBe(true);
    expect(api.token).toBe('tok');
    expect(api.baseUrl).toBe('http://awm.test');
  });

  it('maps a 204 heartbeat to null and a 200 to the AgentControl', async () => {
    const control = { paused: true, pauseReason: null, pausedBy: null, pausedAt: null, stopRequested: false, stopReason: null, stopRequestedAt: null };
    let status = 204;
    const { api } = client(() => (status === 204 ? new Response(null, { status: 204 }) : Response.json(control)));
    expect(await api.heartbeat('A1')).toBeNull();
    status = 200;
    expect(await api.heartbeat('A1')).toEqual(control);
  });

  it('exposes the HTTP status of a failed call', async () => {
    const { api } = client(() => Response.json({ error: 'Task is held by x' }, { status: 409 }));
    const err = await api.claim('A1', 'T1').catch((e: unknown) => e);
    expect(httpStatus(err)).toBe(409);
    expect((err as Error).message).toBe('Task is held by x');
    expect(httpStatus(new Error('x'))).toBeUndefined();
  });
});
