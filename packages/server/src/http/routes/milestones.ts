import { Hono } from 'hono';
import { UpdateMilestoneInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/milestones/:id` (CONTRACT "Milestones"); list/create live under `/api/projects/:id/milestones`. */
export function milestoneRoutes(s: Services) {
  const app = new Hono();

  /** Burn-down + ETA + risk (CONTRACT "Milestone forecast"); read-only. */
  app.get('/:id/forecast', (c) => c.json(s.milestones.forecast(c.req.param('id'))));

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateMilestoneInput);
    return c.json(s.milestones.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.milestones.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
