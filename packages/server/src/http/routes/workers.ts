import {
  RegisterWorkerInput,
  StartWorkerRunInput,
  UpdateWorkerRunInput,
  WorkerStoppedInput,
  WorkersQuery,
} from '@awm/shared';
import { type Context, Hono } from 'hono';
import { ConflictError } from '../../errors.js';
import type { Services } from '../../services/index.js';
import { AGENT_HEADER, headerAgentId, verifyActingAgent } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

/**
 * Worker agent routes act as the worker itself: the header must name `:agentId` (409 otherwise), and the agent is
 * verified (CONTRACT "Agent credentials").
 */
function assertSelf(c: Context, s: Services, agentId: string): void {
  if (headerAgentId(c) !== agentId) {
    throw new ConflictError(`Worker routes require ${AGENT_HEADER} to be the worker agent (${agentId})`);
  }
  verifyActingAgent(c, s, agentId);
}

/** `/api/workers` (CONTRACT "Workers"): `awm worker` slots register, open runs and report their exit. */
export function workerRoutes(s: Services) {
  const app = new Hono();

  /** Workers of the projects the caller sees (`?projectId=` narrows; stopped ones only with `includeStopped=true`). */
  app.get('/', (c) => {
    const query = parseQuery(c, WorkersQuery);
    if (query.projectId) s.access.assertProject(query.projectId);
    return c.json(s.access.filterVisible(s.workers.list(query)));
  });

  /** Registers (or re-registers) the slot agent `worker-<host>-<slot>`; 404 unknown label, 403 hidden project. */
  app.post('/register', async (c) => {
    const input = await parseBody(c, RegisterWorkerInput);
    return c.json(s.workers.register(input));
  });

  /** The worker process exits (204). 409 header is not `:agentId`, 404 unknown worker. */
  app.post('/:agentId/stopped', async (c) => {
    const agentId = c.req.param('agentId');
    assertSelf(c, s, agentId);
    const { reason } = await parseBody(c, WorkerStoppedInput);
    s.workers.stopped(agentId, reason);
    return c.body(null, 204);
  });

  /** Opens a run on a task the worker holds (201). 409 header / open run / task not assigned, 404 worker or task. */
  app.post('/:agentId/runs', async (c) => {
    const agentId = c.req.param('agentId');
    assertSelf(c, s, agentId);
    const input = await parseBody(c, StartWorkerRunInput);
    return c.json(s.workers.startRun(agentId, input), 201);
  });

  return app;
}

/** `/api/worker-runs/:id`: the run's own worker agent updates it (phase, output, outcome). */
export function workerRunRoutes(s: Services) {
  const app = new Hono();

  /** 400 invalid / empty body, 404 unknown run, 409 finished run or not the run's agent. */
  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateWorkerRunInput);
    const agentId = headerAgentId(c);
    if (agentId) verifyActingAgent(c, s, agentId);
    return c.json(s.workers.updateRun(c.req.param('id'), input, agentId));
  });

  return app;
}
