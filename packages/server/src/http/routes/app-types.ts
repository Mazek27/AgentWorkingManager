import { UpdateAppTypeInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/app-types/:id` (CONTRACT "App types"); list/create live under `/api/projects/:id/app-types`. */
export function appTypeRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateAppTypeInput);
    return c.json(s.appTypes.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.appTypes.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
