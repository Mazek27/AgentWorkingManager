import { UpdateFieldInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/fields/:id` (CONTRACT "Custom fields"); list/create live under `/api/projects/:id/fields`. */
export function fieldRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateFieldInput);
    return c.json(s.fields.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.fields.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
