import { MoveSubtaskInput, UpdateSubtaskInput } from '@awm/shared';
import { Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { originalTimestamp } from '../original-time.js';
import { parseBody } from '../validate.js';

export function subtaskRoutes(s: Services) {
  const app = new Hono();

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateSubtaskInput);
    // A replayed hook write (x-awm-original-timestamp) never rolls a newer status back (CONTRACT "Original timestamp").
    return c.json(s.subtasks.update(c.req.param('id'), input, actorFrom(c, s), { at: originalTimestamp(c) }));
  });

  /** Moves the subtask in front of a sibling; CONTRACT "Reordering". */
  app.post('/:id/move', async (c) => {
    const input = await parseBody(c, MoveSubtaskInput);
    return c.json(s.subtasks.move(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Moves the subtask to the trash (CONTRACT "Soft delete"); 404 when unknown, deleted, or its task is deleted. */
  app.delete('/:id', (c) => {
    s.subtasks.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** Restores a deleted subtask (no body); 404 unknown / purged, 409 not deleted or its task is deleted. */
  app.post('/:id/restore', (c) => c.json(s.subtasks.restore(c.req.param('id'), actorFrom(c, s))));

  return app;
}
