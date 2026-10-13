import { Hono } from 'hono';
import { AllQuestionsQuery, AnswerQuestionInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

/** `/api/questions` (CONTRACT "Questions"): the human (or an agent via `x-awm-agent-id`) answers or cancels. */
export function questionRoutes(s: Services) {
  const app = new Hono();

  /** The questions of every project the caller sees, with `projectName` (Inbox / Overview / Agents). */
  app.get('/', (c) => {
    const { status, limit } = parseQuery(c, AllQuestionsQuery);
    return c.json(s.questions.listAcross(status, limit, s.access.visibleProjectIds()));
  });

  app.post('/:id/answer', async (c) => {
    const input = await parseBody(c, AnswerQuestionInput);
    return c.json(s.questions.answer(c.req.param('id'), input, actorFrom(c, s)));
  });

  // No body is needed; any body is ignored.
  app.post('/:id/cancel', (c) => c.json(s.questions.cancel(c.req.param('id'), actorFrom(c, s))));

  return app;
}
