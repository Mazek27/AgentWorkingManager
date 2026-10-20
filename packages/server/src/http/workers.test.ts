import type { RegisterWorkerResult, Worker, WorkerRun } from '@awm/shared';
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

const req = (path: string, method: string, body?: unknown, agentId?: string) =>
  app.request(path, {
    method,
    headers: {
      host: 'localhost:4000',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(agentId ? { 'x-awm-agent-id': agentId } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const register = async (body: Record<string, unknown> = {}): Promise<RegisterWorkerResult> => {
  const res = await req('/api/workers/register', 'POST', {
    project: 'demo',
    host: 'box',
    slot: 1,
    version: '1.0.0',
    ...body,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as RegisterWorkerResult;
};

/** A worker holding a fresh task. */
const setup = async () => {
  const w = await register();
  const task = services.tasks.create({ projectId: w.projectId, title: 'T' });
  services.tasks.claim(task.id, w.agentId);
  return { ...w, task };
};

describe('REST /api/workers', () => {
  it('POST /register passes repoUrl to the project resolution', async () => {
    const proj = services.projects.create({ name: 'canonical', repoUrl: 'https://github.com/o/r' });
    const w = await register({ project: 'other-name', repoUrl: 'git@github.com:o/r.git' });
    expect(w.projectId).toBe(proj.id);
  });

  it('POST /register: 200 result, 400 invalid body, 404 unknown label', async () => {
    const w = await register({ config: { model: 'opus' } });
    expect(w).toMatchObject({ agentName: 'worker-box-1', reviewRequired: false, labelId: null });
    expect(
      (await req('/api/workers/register', 'POST', { project: 'demo', host: 'box', slot: 0, version: '1' })).status,
    ).toBe(400);
    expect((await req('/api/workers/register', 'POST', { project: 'demo', host: 'box', slot: 1 })).status).toBe(400);
    const unknown = await req('/api/workers/register', 'POST', {
      project: 'demo',
      host: 'box',
      slot: 1,
      version: '1',
      label: 'nope',
    });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toMatch(/Label not found: nope/);
    services.labels.create(w.projectId, { name: 'ready-for-agent' });
    // The project may be given by id too.
    const withLabel = await register({ project: w.projectId, label: 'ready-for-agent' });
    expect(withLabel.agentId).toBe(w.agentId);
    expect(withLabel.labelId).not.toBeNull();
  });

  it('GET lists running workers; includeStopped adds stopped ones; projectId narrows; 400 / 404 bad query', async () => {
    const a = await register();
    const b = await register({ slot: 2 });
    expect((await req(`/api/workers/${a.agentId}/stopped`, 'POST', { reason: 'SIGTERM' }, a.agentId)).status).toBe(204);
    const running = (await (await req('/api/workers', 'GET')).json()) as Worker[];
    expect(running.map((w) => w.agent.id)).toEqual([b.agentId]);
    const all = (await (
      await req(`/api/workers?includeStopped=true&projectId=${a.projectId}`, 'GET')
    ).json()) as Worker[];
    expect(all.map((w) => [w.slot, w.stoppedAt !== null])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect((await req('/api/workers?includeStopped=maybe', 'GET')).status).toBe(400);
    expect((await req('/api/workers?projectId=nope', 'GET')).status).toBe(404);
  });

  it('POST /:agentId/stopped: 409 without the matching header, 404 for an agent that is not a worker, 400 no reason', async () => {
    const w = await register();
    expect((await req(`/api/workers/${w.agentId}/stopped`, 'POST', { reason: 'x' })).status).toBe(409);
    const other = services.agents.register({ name: 'alice', project: 'demo' }).agent;
    expect((await req(`/api/workers/${w.agentId}/stopped`, 'POST', { reason: 'x' }, other.id)).status).toBe(409);
    expect((await req(`/api/workers/${other.id}/stopped`, 'POST', { reason: 'x' }, other.id)).status).toBe(404);
    expect((await req(`/api/workers/${w.agentId}/stopped`, 'POST', {}, w.agentId)).status).toBe(400);
  });

  it('POST /:agentId/runs: 201 run, 409 header / open run / not assigned, 404 task', async () => {
    const { agentId, projectId, task } = await setup();
    const url = `/api/workers/${agentId}/runs`;
    expect((await req(url, 'POST', { taskId: task.id })).status).toBe(409);
    expect((await req(url, 'POST', { taskId: 'nope' }, agentId)).status).toBe(404);
    const other = services.tasks.create({ projectId, title: 'O' });
    expect((await req(url, 'POST', { taskId: other.id }, agentId)).status).toBe(409);
    const res = await req(url, 'POST', { taskId: task.id, branch: 'awm/t' }, agentId);
    expect(res.status).toBe(201);
    const run = (await res.json()) as WorkerRun;
    expect(run).toMatchObject({ taskId: task.id, attempt: 1, phase: 'claim', branch: 'awm/t', outcome: null });
    const dup = await req(url, 'POST', { taskId: task.id }, agentId);
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: string }).error).toMatch(/already has an open run/);
    expect((await req(url, 'POST', {}, agentId)).status).toBe(400);
  });
});

describe('REST /api/worker-runs and /api/tasks/:id/worker-runs', () => {
  it('PATCH /:id: 200, 400 empty / invalid, 404 unknown, 409 wrong agent or finished run', async () => {
    const { agentId, task } = await setup();
    const run = (await (
      await req(`/api/workers/${agentId}/runs`, 'POST', { taskId: task.id }, agentId)
    ).json()) as WorkerRun;
    const url = `/api/worker-runs/${run.id}`;
    expect((await req(url, 'PATCH', {}, agentId)).status).toBe(400);
    expect((await req(url, 'PATCH', { phase: 'coding' }, agentId)).status).toBe(400);
    expect((await req('/api/worker-runs/nope', 'PATCH', { phase: 'agent' }, agentId)).status).toBe(404);
    expect((await req(url, 'PATCH', { phase: 'agent' })).status).toBe(409);
    const ok = await req(url, 'PATCH', { phase: 'agent', sessionId: 's1' }, agentId);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ phase: 'agent', sessionId: 's1' });
    const fin = await req(url, 'PATCH', { outcome: 'failed', error: 'boom', escalated: true }, agentId);
    expect(await fin.json()).toMatchObject({ outcome: 'failed', error: 'boom', escalated: true });
    expect((await req(url, 'PATCH', { phase: 'pr' }, agentId)).status).toBe(409);
  });

  it('PATCH exitCode: 409 without an outcome, stored with one; GET /api/workers lists it in recentRuns with taskKey', async () => {
    const { agentId, task } = await setup();
    const run = (await (
      await req(`/api/workers/${agentId}/runs`, 'POST', { taskId: task.id }, agentId)
    ).json()) as WorkerRun;
    const url = `/api/worker-runs/${run.id}`;
    expect((await req(url, 'PATCH', { exitCode: 0 }, agentId)).status).toBe(409);
    expect((await req(url, 'PATCH', { outcome: 'failed', exitCode: 'x' }, agentId)).status).toBe(400);
    const fin = await req(url, 'PATCH', { outcome: 'failed', exitCode: 2 }, agentId);
    expect(await fin.json()).toMatchObject({ outcome: 'failed', exitCode: 2 });
    const list = (await (await req('/api/workers', 'GET')).json()) as Worker[];
    expect(list[0]!.currentRun).toBeNull();
    expect(list[0]!.recentRuns).toHaveLength(1);
    expect(list[0]!.recentRuns[0]).toMatchObject({ id: run.id, exitCode: 2, taskTitle: 'T' });
    expect(list[0]!.recentRuns[0]!.taskKey).toMatch(/-\d+$/);
  });

  it('GET /api/tasks/:id/worker-runs: newest first; 404 unknown task', async () => {
    const { agentId, task } = await setup();
    const first = (await (
      await req(`/api/workers/${agentId}/runs`, 'POST', { taskId: task.id }, agentId)
    ).json()) as WorkerRun;
    await req(`/api/worker-runs/${first.id}`, 'PATCH', { outcome: 'timeout' }, agentId);
    await new Promise((r) => setTimeout(r, 5));
    const second = (await (
      await req(`/api/workers/${agentId}/runs`, 'POST', { taskId: task.id }, agentId)
    ).json()) as WorkerRun;
    expect(second.attempt).toBe(2);
    const res = await req(`/api/tasks/${task.id}/worker-runs`, 'GET');
    expect(res.status).toBe(200);
    expect(((await res.json()) as WorkerRun[]).map((r) => r.id)).toEqual([second.id, first.id]);
    expect((await req('/api/tasks/nope/worker-runs', 'GET')).status).toBe(404);
  });
});
