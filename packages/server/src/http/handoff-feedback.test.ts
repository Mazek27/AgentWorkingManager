import type { HandoffFeedback, ProjectMetrics, TaskDetail } from '@awm/shared';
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

const req = (path: string, method: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { host: 'localhost:4000', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const setup = () => {
  const { agent } = services.agents.register({ name: 'alice', project: 'demo' });
  const task = services.tasks.create({ projectId: agent.projectId, title: 'T' });
  return { agent, task };
};
const handoff = (taskId: string, changed = 'Did it') =>
  services.tasks.update(taskId, { summary: { changed, files: ['a.ts'], remaining: '' } });
const detail = async (taskId: string) => (await (await req(`/api/tasks/${taskId}`, 'GET')).json()) as TaskDetail;

describe('handoff feedback', () => {
  it('rejects rating a task without a handoff (409)', async () => {
    const { task } = setup();
    const res = await req(`/api/tasks/${task.id}/handoff-feedback`, 'PUT', { kind: 'up' });
    expect(res.status).toBe(409);
  });

  it('sets, replaces and clears a rating; the task detail carries it', async () => {
    const { task } = setup();
    handoff(task.id);
    expect((await detail(task.id)).handoffFeedback).toBeNull();

    const up = await req(`/api/tasks/${task.id}/handoff-feedback`, 'PUT', { kind: 'up', reason: 'unclear' });
    expect(up.status).toBe(200);
    expect((await up.json()) as HandoffFeedback).toMatchObject({
      kind: 'up',
      reason: null,
      comment: null,
      taskId: task.id,
    });

    const down = await req(`/api/tasks/${task.key}/handoff-feedback`, 'PUT', {
      kind: 'down',
      reason: 'other',
      comment: '  no files  ',
    });
    expect(((await down.json()) as HandoffFeedback).comment).toBe('no files');
    expect((await detail(task.id)).handoffFeedback).toMatchObject({ kind: 'down', reason: 'other' });
    // one row per handoff and rater: the second PUT replaced the first
    expect(services.handoffFeedback.forTask(task.id)?.kind).toBe('down');

    expect((await req(`/api/tasks/${task.id}/handoff-feedback`, 'DELETE')).status).toBe(204);
    expect((await detail(task.id)).handoffFeedback).toBeNull();
    expect((await req(`/api/tasks/${task.id}/handoff-feedback`, 'DELETE')).status).toBe(204);
  });

  it('a new handoff starts unrated; bad input is a 400', async () => {
    const { task } = setup();
    handoff(task.id);
    await req(`/api/tasks/${task.id}/handoff-feedback`, 'PUT', { kind: 'up' });
    await new Promise((r) => setTimeout(r, 5));
    handoff(task.id, 'Did more');
    expect((await detail(task.id)).handoffFeedback).toBeNull();
    expect((await req(`/api/tasks/${task.id}/handoff-feedback`, 'PUT', { kind: 'meh' })).status).toBe(400);
  });

  it('is aggregated in the project metrics: counts per kind and the top reasons of the downs', async () => {
    const { agent, task } = setup();
    const t2 = services.tasks.create({ projectId: agent.projectId, title: 'T2' });
    const t3 = services.tasks.create({ projectId: agent.projectId, title: 'T3' });
    for (const t of [task, t2, t3]) handoff(t.id);
    await req(`/api/tasks/${task.id}/handoff-feedback`, 'PUT', { kind: 'down', reason: 'too_long' });
    await req(`/api/tasks/${t2.id}/handoff-feedback`, 'PUT', { kind: 'down', reason: 'too_long' });
    await req(`/api/tasks/${t3.id}/handoff-feedback`, 'PUT', { kind: 'up' });
    const m = (await (await req(`/api/projects/${agent.projectId}/metrics`, 'GET')).json()) as ProjectMetrics;
    expect(m.handoffFeedback).toEqual({ up: 1, down: 2, topReasons: [{ reason: 'too_long', count: 2 }] });
  });
});
