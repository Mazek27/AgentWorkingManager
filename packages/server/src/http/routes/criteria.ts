import { Hono } from 'hono';
import { MoveCriterionInput, UpdateCriterionInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** Acceptance criteria by id (CONTRACT "Acceptance criteria"); adding lives under `/api/tasks/:id/criteria`. */
export function criteriaRoutes(s: Services) {
  const app = new Hono();

  /** Ticks / unticks or edits a criterion; 404 when unknown or its task is deleted. */
  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateCriterionInput);
    return c.json(s.criteria.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Moves a criterion in front of a sibling (`beforeId`, null / stale = end); 404 when unknown or its task is deleted. */
  app.post('/:id/move', async (c) => {
    const input = await parseBody(c, MoveCriterionInput);
    return c.json(s.criteria.move(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Removes a criterion for good (no trash); 404 when unknown or its task is deleted. */
  app.delete('/:id', (c) => {
    s.criteria.remove(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
