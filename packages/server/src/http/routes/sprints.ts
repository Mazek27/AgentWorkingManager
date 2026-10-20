import { CompleteSprintInput, UpdateSprintInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/sprints/:id` (CONTRACT "Sprints"); list/create live under `/api/projects/:id/sprints`. */
export function sprintRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateSprintInput);
    return c.json(s.sprints.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.post('/:id/start', (c) => c.json(s.sprints.start(c.req.param('id'), actorFrom(c, s))));

  app.post('/:id/complete', async (c) => {
    const input = await parseBody(c, CompleteSprintInput);
    return c.json(s.sprints.complete(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.sprints.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
