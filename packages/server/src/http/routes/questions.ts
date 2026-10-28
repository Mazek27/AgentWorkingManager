import { AllQuestionsQuery, AnswerQuestionInput, CancelQuestionInput } from '@awm/shared';
import { Hono } from 'hono';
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

  // The body is optional: `{reason?}` (no body or an empty one = no reason).
  app.post('/:id/cancel', async (c) => {
    const hasJson = (c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json');
    const text = hasJson ? await c.req.text() : '';
    const input = text.trim() ? await parseBody(c, CancelQuestionInput) : {};
    return c.json(s.questions.cancel(c.req.param('id'), actorFrom(c, s), 'cancelled', input.reason));
  });

  return app;
}
