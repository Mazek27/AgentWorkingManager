import { CounterNameSchema, ReserveNumberInputSchema } from '@awm/shared';
import { Hono } from 'hono';
import { InvalidInputError, NotFoundError } from '../../errors.js';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

const ReserveBody = ReserveNumberInputSchema.omit({ counter: true });

/**
 * `/api/projects/:id/counters...` and `/reservations/:rid/release` (CONTRACT "Number reservations"), mounted next
 * to the project routes. Reserve / release act as the agent named by `x-awm-agent-id` when valid, else as the UI
 * user; viewers are refused for writes by the auth guard.
 */
export function counterRoutes(s: Services) {
  const app = new Hono();

  app.get('/:id/counters', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const rawCounter = c.req.query('counter');
    let counter: string | undefined;
    if (rawCounter !== undefined) {
      const r = CounterNameSchema.safeParse(rawCounter);
      if (!r.success) throw new InvalidInputError(`Invalid counter name "${rawCounter}"`);
      counter = r.data;
    }
    const inc = c.req.query('includeReleased');
    return c.json(s.counters.list(id, { counter, includeReleased: inc === '1' || inc === 'true' }));
  });

  app.post('/:id/counters/:name/reserve', async (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const raw = c.req.param('name');
    const name = CounterNameSchema.safeParse(raw);
    if (!name.success) throw new InvalidInputError(`Invalid counter name "${raw}"`);
    const body = await parseBody(c, ReserveBody);
    const task = s.tasks.findRef(body.taskId);
    if (!task) throw new NotFoundError('Task', body.taskId);
    if (task.projectId !== id) throw new InvalidInputError('The task belongs to another project');
    return c.json(s.counters.reserve(actorFrom(c, s), { ...body, counter: name.data }));
  });

  app.post('/:id/reservations/:rid/release', (c) => {
    const id = c.req.param('id');
    s.projects.mustGet(id);
    const rid = c.req.param('rid');
    if (s.counters.get(rid)?.projectId !== id) throw new NotFoundError('Reservation', rid);
    return c.json(s.counters.release(actorFrom(c, s), rid));
  });

  return app;
}
