import { Hono } from 'hono';
import { AddNoteInput, AddSubtasksInput, CreateTaskInput, UpdateTaskInput } from '@awm/shared';
import type { Services } from '../../services/index.js';
import { parseBody } from '../validate.js';

export function taskRoutes(s: Services) {
  const app = new Hono();

  app.post('/', async (c) => {
    // The UI never acts as an agent: drop any agentId so activity stays unattributed (null).
    const { agentId: _ignored, ...input } = await parseBody(c, CreateTaskInput);
    return c.json(s.tasks.create(input), 201);
  });

  app.get('/:id', (c) => {
    const id = c.req.param('id');
    const task = s.tasks.get(id);
    if (!task) return c.json({ error: `Task not found: ${id}` }, 404);
    return c.json(task);
  });

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateTaskInput);
    return c.json(s.tasks.update(c.req.param('id'), input));
  });

  app.delete('/:id', (c) => {
    s.tasks.delete(c.req.param('id'));
    return c.body(null, 204);
  });

  app.post('/:id/subtasks', async (c) => {
    const input = await parseBody(c, AddSubtasksInput);
    return c.json(s.subtasks.add(c.req.param('id'), input), 201);
  });

  app.post('/:id/notes', async (c) => {
    const input = await parseBody(c, AddNoteInput);
    return c.json(s.tasks.addNote(c.req.param('id'), input));
  });

  return app;
}
