import { Hono } from 'hono';
import { UpdateDecisionInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/decisions/:id` (CONTRACT "Decision log"); list/create live under `/api/projects/:id/decisions`. */
export function decisionRoutes(s: Services) {
  const app = new Hono();

  app.get('/:id', (c) => c.json(s.decisions.mustGet(c.req.param('id'))));

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateDecisionInput);
    return c.json(s.decisions.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  return app;
}
