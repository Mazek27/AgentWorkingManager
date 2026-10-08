import { type Context, Hono } from 'hono';
import {
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  CreateTaskInput,
  ListNoteVersionsQuery,
  MoveTaskInput,
  ReleaseTaskBody,
  SyncSubtasksInput,
  UpdateTaskInput,
} from '@awm/shared';
import type { Services } from '../../services/index.js';
import { AGENT_HEADER, actorFrom } from '../actor.js';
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

  /**
   * Claim / release over REST (CONTRACT "Claiming"): the agent is the `x-awm-agent-id` header, which must name a
   * registered agent (400 otherwise); the services enforce the claim rules (404 / 409).
   */
  const noAgent = (c: Context) => c.json({ error: `Claiming requires a registered agent: send ${AGENT_HEADER}` }, 400);

  app.post('/:id/claim', (c) => {
    const agentId = actorFrom(c, s)?.agentId;
    if (!agentId) return noAgent(c);
    return c.json(s.tasks.claim(c.req.param('id'), agentId));
  });

  app.post('/:id/release', async (c) => {
    const agentId = actorFrom(c, s)?.agentId;
    if (!agentId) return noAgent(c);
    // The body is optional (`{note?}`); without a content type it is treated as `{}`.
    const input = c.req.header('content-type') ? await parseBody(c, ReleaseTaskBody) : {};
    const id = c.req.param('id');
    s.tasks.release(id, agentId, input.note);
    const task = s.tasks.get(id);
    if (!task) return c.json({ error: `Task not found: ${id}` }, 404);
    return c.json(task);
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
