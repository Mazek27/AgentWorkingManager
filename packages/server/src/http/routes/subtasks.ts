import { Hono } from 'hono';
import { MoveSubtaskInput, UpdateSubtaskInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody } from '../validate.js';

export function subtaskRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateSubtaskInput);
    return c.json(s.subtasks.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Moves the subtask in front of a sibling; CONTRACT "Reordering". */
  app.post('/:id/move', async (c) => {
    const input = await parseBody(c, MoveSubtaskInput);
    return c.json(s.subtasks.move(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.subtasks.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  return app;
}
