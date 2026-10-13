import { type Context, Hono } from 'hono';
import {
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  AttachDocumentInput,
  CloneTaskInput,
  CreateTaskInput,
  GetTaskQuery,
  LinkTasksInput,
  ListDocumentsQuery,
  ListNoteEntriesQuery,
  ListNoteVersionsQuery,
  MoveTaskInput,
  ReleaseTaskBody,
  ReturnTaskInput,
  SyncSubtasksInput,
  TaskActivityQuerySchema,
  UpdateTaskInput,
  type ClaimTaskResult,
} from '@awm/shared';
import type { Services } from '../../services/index.js';
import { AGENT_HEADER, actorFrom } from '../actor.js';
import { originalTimestamp } from '../original-time.js';
import { parseBody, parseQuery } from '../validate.js';

export function taskRoutes(s: Services) {
  const app = new Hono();

  app.post('/', async (c) => {
    // The body may not assign an agent (UI); only a verified x-awm-agent-id header assigns the task to that agent.
    const { agentId: _ignored, ...input } = await parseBody(c, CreateTaskInput);
    const actor = actorFrom(c, s);
    return c.json(s.tasks.create({ ...input, ...(actor ? { agentId: actor.agentId } : {}) }, actor), 201);
  });

  /**
   * A deleted task is a 404 (with the restore hint) unless `?includeDeleted=true` (the UI's trash view).
   * `?activityLimit=0..50` caps `activity` (default 50).
   */
  app.get('/:id', (c) => {
    const { includeDeleted, activityLimit } = parseQuery(c, GetTaskQuery);
    return c.json(s.tasks.mustGet(c.req.param('id'), { includeDeleted, activityLimit }));
  });

  /** The task's activity, newest first, paged with `before` (CONTRACT "Pagination"); 404 unknown task. */
  app.get('/:id/activity', (c) => {
    const query = parseQuery(c, TaskActivityQuerySchema);
    return c.json(s.tasks.activity(c.req.param('id'), query));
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
    const detail = s.tasks.claim(c.req.param('id'), agentId);
    // Computed after the claim committed: the WIP limit only warns, it never blocks (CONTRACT "Priority and WIP limit").
    const wipWarning = s.tasks.wipWarning(agentId);
    const result: ClaimTaskResult = wipWarning ? { ...detail, wipWarning } : detail;
    return c.json(result);
  });

  app.post('/:id/release', async (c) => {
    const agentId = actorFrom(c, s)?.agentId;
    if (!agentId) return noAgent(c);
    // The body is optional (`{note?}`); without a content type it is treated as `{}`.
    const input = c.req.header('content-type') ? await parseBody(c, ReleaseTaskBody) : {};
    const id = c.req.param('id');
    s.tasks.release(id, agentId, input.note);
    return c.json(s.tasks.mustGet(id));
  });

  /**
   * Sends a task in review back to `in_progress` with a comment (CONTRACT "Review gate"); the human only: 409 with a
   * valid `x-awm-agent-id`, for a task not in review.
   */
  app.post('/:id/return', async (c) => {
    const input = await parseBody(c, ReturnTaskInput);
    return c.json(s.tasks.returnFromReview(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Moves the task to the trash (CONTRACT "Soft delete"); 404 when unknown or already deleted. */
  app.delete('/:id', (c) => {
    s.tasks.delete(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** Copies the task as a new `todo` task (CONTRACT "Cloning"); 201 with the copy's TaskDetail. Body optional. */
  app.post('/:id/clone', async (c) => {
    const input = c.req.header('content-type') ? await parseBody(c, CloneTaskInput) : {};
    return c.json(s.tasks.clone(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** Restores a deleted task (no body); 404 unknown / purged, 409 not deleted. */
  app.post('/:id/restore', (c) => c.json(s.tasks.restore(c.req.param('id'), actorFrom(c, s))));

  app.post('/:id/subtasks', async (c) => {
    const input = await parseBody(c, AddSubtasksInput);
    return c.json(s.subtasks.add(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.put('/:id/subtasks/sync', async (c) => {
    const input = await parseBody(c, SyncSubtasksInput);
    return c.json(s.subtasks.sync(c.req.param('id'), input, actorFrom(c, s), { at: originalTimestamp(c) }));
  });

  app.post('/:id/notes', async (c) => {
    const input = await parseBody(c, AddNoteInput);
    return c.json(s.tasks.addNote(c.req.param('id'), input, actorFrom(c, s), { at: originalTimestamp(c) }));
  });

  /** Previous versions of the task's notes (or of one subtask's with `?subtaskId=`), newest first. */
  app.get('/:id/note-versions', (c) => {
    const { subtaskId } = parseQuery(c, ListNoteVersionsQuery);
    return c.json(s.noteVersions.list(c.req.param('id'), subtaskId));
  });

  /** Note entries of the task, newest first (`?subtaskId=&before=&limit=`); CONTRACT "Note entries". */
  app.get('/:id/note-entries', (c) => c.json(s.noteEntries.list(c.req.param('id'), parseQuery(c, ListNoteEntriesQuery))));

  /** Document metas of the task, or of one subtask with `?subtaskId=`; CONTRACT "Documents". */
  app.get('/:id/documents', (c) => {
    const { subtaskId } = parseQuery(c, ListDocumentsQuery);
    return c.json(s.documents.list(c.req.param('id'), subtaskId));
  });

  /** Attaches a Markdown document: 201 for a new document or version, 200 with `unchanged: true` for identical content. */
  app.post('/:id/documents', async (c) => {
    const input = await parseBody(c, AttachDocumentInput);
    const result = s.documents.attach(c.req.param('id'), input, actorFrom(c, s));
    return c.json(result, result.unchanged ? 200 : 201);
  });

  /** Appends linked files/commits to the task or one of its subtasks; returns the TaskDetail. */
  app.post('/:id/links', async (c) => {
    const input = await parseBody(c, AddLinksInput);
    const id = c.req.param('id');
    s.tasks.addLinks(id, input, actorFrom(c, s), { at: originalTimestamp(c) });
    return c.json(s.tasks.mustGet(id));

  });

  /** Relates the task to targets (CONTRACT "Task relations"); 200 with LinkTasksResult, 400 / 404 / 409. */
  app.post('/:id/relations', async (c) => {
    const input = await parseBody(c, LinkTasksInput);
    return c.json(s.relations.link(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Removes the relation with `otherId` (any kind, either direction); 200 with LinkTasksResult (`removed` 0 when none). */
  app.delete('/:id/relations/:otherId', (c) =>
    c.json(s.relations.unlink(c.req.param('id'), { targets: [c.req.param('otherId')] }, actorFrom(c, s))),
  );

  return app;
}
