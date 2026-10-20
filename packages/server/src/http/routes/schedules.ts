import { UpdateScheduleInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/schedules/:id` (CONTRACT "Recurring tasks"); list/create live under `/api/projects/:id/schedules`. */
export function scheduleRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateScheduleInput);
    return c.json(s.schedules.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.schedules.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** "Run now": creates the task at once (ScheduleRunResult); `nextRunAt` is unchanged. */
  app.post('/:id/run', (c) => c.json(s.schedules.runNow(c.req.param('id'), actorFrom(c, s)), 201));

  return app;
}
