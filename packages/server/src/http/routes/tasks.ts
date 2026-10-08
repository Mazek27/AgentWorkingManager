import { Hono } from 'hono';
import {
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  CreateTaskInput,
  ListNoteVersionsQuery,
  MoveTaskInput,
  SyncSubtasksInput,
  UpdateTaskInput,
} from '@awm/shared';
import type { Services } from '../../services/index.js';
import { actorFrom } from '../actor.js';
import { parseBody, parseQuery } from '../validate.js';

export function taskRoutes(s: Services) {
  const app = new Hono();

  app.post('/', async (c) => {
    // The body may not assign an agent (UI); only a verified x-awm-agent-id header assigns the task to that agent.
    const { agentId: _ignored, ...input } = await parseBody(c, CreateTaskInput);
    const actor = actorFrom(c, s);
    return c.json(s.tasks.create({ ...input, ...(actor ? { agentId: actor.agentId } : {}) }, actor), 201);
  });

  app.get('/:id', (c) => {
    const id = c.req.param('id');
    const task = s.tasks.get(id);
    if (!task) return c.json({ error: `Task not found: ${id}` }, 404);
    return c.json(task);
  });

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateTaskInput);
    return c.json(s.tasks.update(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Reorders (and with `status` re-statuses) the task; CONTRACT "Reordering". */
  app.post('/:id/move', async (c) => {
    const input = await parseBody(c, MoveTaskInput);
    return c.json(s.tasks.move(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id', (c) => {
    s.tasks.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  app.post('/:id/subtasks', async (c) => {
    const input = await parseBody(c, AddSubtasksInput);
    return c.json(s.subtasks.add(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.put('/:id/subtasks/sync', async (c) => {
    const input = await parseBody(c, SyncSubtasksInput);
    return c.json(s.subtasks.sync(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.post('/:id/notes', async (c) => {
    const input = await parseBody(c, AddNoteInput);
    return c.json(s.tasks.addNote(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Previous versions of the task's notes (or of one subtask's with `?subtaskId=`), newest first. */
  app.get('/:id/note-versions', (c) => {
    const { subtaskId } = parseQuery(c, ListNoteVersionsQuery);
    return c.json(s.noteVersions.list(c.req.param('id'), subtaskId));
  });

  /** Appends linked files/commits to the task or one of its subtasks; returns the TaskDetail. */
  app.post('/:id/links', async (c) => {
    const input = await parseBody(c, AddLinksInput);
    const id = c.req.param('id');
    s.tasks.addLinks(id, input, actorFrom(c, s));
    const task = s.tasks.get(id);
    if (!task) return c.json({ error: `Task not found: ${id}` }, 404);
    return c.json(task);
  });

  return app;
}
