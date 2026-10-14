import { Hono } from 'hono';
import { DecisionVoteInput, UpdateDecisionInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

/** `/api/decisions/:id` (CONTRACT "Decision log"); list/create live under `/api/projects/:id/decisions`. */
export function decisionRoutes(s: Services) {
  const app = new Hono();

  app.get('/:id', (c) => c.json(s.decisions.mustGet(c.req.param('id'), actorFrom(c, s))));

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateDecisionInput);
    return c.json(s.decisions.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.put('/:id/vote', async (c) => {
    const { vote } = await parseBody(c, DecisionVoteInput);
    return c.json(s.decisions.setVote(c.req.param('id'), vote, actorFrom(c, s)));
  });

  app.delete('/:id/vote', (c) => c.json(s.decisions.clearVote(c.req.param('id'), actorFrom(c, s))));

  app.get('/:id/votes', (c) => {
    s.decisions.mustGet(c.req.param('id'));
    return c.json(s.decisions.votersOf(c.req.param('id')));
  });

  return app;
}
