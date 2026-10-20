import { UpdateLabelInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/labels/:id` (CONTRACT "Labels"); list/create live under `/api/projects/:id/labels`. */
export function labelRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateLabelInput);
    return c.json(s.labels.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.labels.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
