import {
  AddCommentInput,
  AddCriteriaInput,
  AddLinksInput,
  AddNoteInput,
  AddSubtasksInput,
  AttachDocumentInput,
  type ClaimTaskResult,
  CloneTaskInput,
  CreateTaskInput,
  GetTaskQuery,
  LinkTasksInput,
  ListCommentsQuery,
  ListDocumentsQuery,
  ListNoteEntriesQuery,
  ListNoteVersionsQuery,
  MoveTaskInput,
  RecordGateCheckInput,
  ReleasePathsInputSchema,
  ReleaseTaskBody,
  ReportCheckInputSchema,
  ReservePathsInputSchema,
  ReturnTaskInput,
  ReviewRecordInput,
  SetHandoffFeedbackInput,
  SyncSubtasksInput,
  TaskActivityQuerySchema,
  type TaskDetailWithWarnings,
  UpdateTaskInput,
} from '@awm/shared';
import { type Context, Hono } from 'hono';
import type { Services } from '../../services/index.js';
import { unmodelled, withModelWarning } from '../../services/model-warning.js';
import { AGENT_HEADER, actorFrom } from '../actor.js';
import { originalTimestamp } from '../original-time.js';
import { parseBody, parseQuery } from '../validate.js';

export function taskRoutes(s: Services) {
  const app = new Hono();
  /** The `:id` path param as a task id: a task key (`AWM-12`, any case) resolves to its id (CONTRACT "Task keys"). */
  const taskId = (c: Context) => s.tasks.resolveRef(c.req.param('id') ?? '');

  app.post('/', async (c) => {
    // The body may not assign an agent (UI); only a verified x-awm-agent-id header assigns the task to that agent.
    const { agentId: _ignored, ...input } = await parseBody(c, CreateTaskInput);
    s.access.assertProject(input.projectId);
    const actor = actorFrom(c, s);
    const detail = s.tasks.create({ ...input, ...(actor ? { agentId: actor.agentId } : {}) }, actor);
    return c.json({ ...detail, ...withModelWarning(unmodelled(input.subtasks)) }, 201);
  });

  /**
   * A deleted task is a 404 (with the restore hint) unless `?includeDeleted=true` (the UI's trash view).
   * `?activityLimit=0..50` caps `activity` (default 50).
   */
  app.get('/:id', (c) => {
    const { includeDeleted, activityLimit } = parseQuery(c, GetTaskQuery);
    const detail = s.tasks.mustGet(taskId(c), { includeDeleted, activityLimit });
    const warnings = detail.deletedAt ? [] : s.tasks.overlapWarnings(detail);
    const result: TaskDetailWithWarnings = warnings.length ? { ...detail, warnings } : detail;
    return c.json(result);
  });

  /** The task's worker runs, newest first (CONTRACT "Workers"); 404 unknown or deleted task. */
  app.get('/:id/worker-runs', (c) => c.json(s.workers.runsOf(taskId(c))));

  /** The task's steps and child tasks on a time axis with effort (CONTRACT "Task trace"); read-only, 404 unknown or deleted task. */
  app.get('/:id/trace', (c) => c.json(s.trace.get(taskId(c))));

  /** The task's activity, newest first, paged with `before` (CONTRACT "Pagination"); 404 unknown task. */
  app.get('/:id/activity', (c) => {
    const query = parseQuery(c, TaskActivityQuerySchema);
    return c.json(s.tasks.activity(taskId(c), query));
  });

  /** The task's handoff history (task.handoff rows + claims / releases), oldest first; 404 unknown task. */
  app.get('/:id/handoffs', (c) => c.json(s.tasks.handoffHistory(taskId(c))));

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateTaskInput);
    return c.json(s.tasks.update(taskId(c), input, actorFrom(c, s)));
  });

  /** Reorders (and with `status` re-statuses) the task; CONTRACT "Reordering". */
  app.post('/:id/move', async (c) => {
    const input = await parseBody(c, MoveTaskInput);
    return c.json(s.tasks.move(taskId(c), input, actorFrom(c, s)));
  });

  /**
   * Claim / release over REST (CONTRACT "Claiming"): the agent is the `x-awm-agent-id` header, which must name a
   * registered agent (400 otherwise); the services enforce the claim rules (404 / 409).
   */
  const noAgent = (c: Context) => c.json({ error: `Claiming requires a registered agent: send ${AGENT_HEADER}` }, 400);

  app.post('/:id/claim', (c) => {
    const agentId = actorFrom(c, s)?.agentId;
    if (!agentId) return noAgent(c);
    const { task: detail, warnings } = s.tasks.claimWithWarnings(taskId(c), agentId);
    // Computed after the claim committed: the WIP limit only warns, it never blocks (CONTRACT "Priority and WIP limit").
    const wipWarning = s.tasks.wipWarning(agentId);
    const result: ClaimTaskResult = {
      ...detail,
      ...(wipWarning ? { wipWarning } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
    return c.json(result);
  });

  app.post('/:id/release', async (c) => {
    const agentId = actorFrom(c, s)?.agentId;
    if (!agentId) return noAgent(c);
    // The body is optional (`{note?}`); without a content type it is treated as `{}`.
    const input = c.req.header('content-type') ? await parseBody(c, ReleaseTaskBody) : {};
    const id = taskId(c);
    s.tasks.release(id, agentId, input.note);
    return c.json(s.tasks.mustGet(id));
  });

  /** The caller's rating of the latest handoff (CONTRACT "Handoff feedback"); 409 for a task without a handoff. */
  app.get('/:id/handoff-feedback', (c) => c.json(s.handoffFeedback.forTask(taskId(c))));

  app.put('/:id/handoff-feedback', async (c) => {
    const input = await parseBody(c, SetHandoffFeedbackInput);
    return c.json(s.handoffFeedback.set(taskId(c), input));
  });

  app.delete('/:id/handoff-feedback', (c) => {
    s.handoffFeedback.clear(taskId(c));
    return c.body(null, 204);
  });

  /** Advisory path reservations (CONTRACT "Path reservations"): overlaps are warnings in the result, never errors. */
  app.get('/:id/paths', (c) => c.json(s.pathReservations.listForTask(taskId(c))));

  app.post('/:id/paths', async (c) => {
    const input = await parseBody(c, ReservePathsInputSchema);
    return c.json(s.pathReservations.reserve(taskId(c), input, actorFrom(c, s)));
  });

  app.delete('/:id/paths', async (c) => {
    // The body is optional (`{paths?}`); without a content type every reservation of the task goes.
    const input = c.req.header('content-type') ? await parseBody(c, ReleasePathsInputSchema) : {};
    return c.json(s.pathReservations.release(taskId(c), input, actorFrom(c, s)));
  });

  /**
   * Sends a task in review back to `in_progress` with a comment (CONTRACT "Review gate"); the human only: 409 with a
   * valid `x-awm-agent-id`, for a task not in review.
   */
  app.post('/:id/return', async (c) => {
    const input = await parseBody(c, ReturnTaskInput);
    return c.json(s.tasks.returnFromReview(taskId(c), input, actorFrom(c, s)));
  });

  /** Moves the task to the trash (CONTRACT "Soft delete"); 404 when unknown or already deleted. */
  app.delete('/:id', (c) => {
    s.tasks.delete(taskId(c), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** Copies the task as a new `todo` task (CONTRACT "Cloning"); 201 with the copy's TaskDetail. Body optional. */
  app.post('/:id/clone', async (c) => {
    const input = c.req.header('content-type') ? await parseBody(c, CloneTaskInput) : {};
    return c.json(s.tasks.clone(taskId(c), input, actorFrom(c, s)), 201);
  });

  /** Restores a deleted task (no body); 404 unknown / purged, 409 not deleted. */
  /** Watchers of the task (CONTRACT "Watchers and notifications"); 404 unknown / trashed task. */
  app.get('/:id/watchers', (c) => c.json(s.watchers.list(taskId(c))));
  /** The signed-in user watches / stops watching the task; 409 for an anonymous request. */
  app.put('/:id/watch', (c) => c.json(s.watchers.watch(taskId(c))));
  app.delete('/:id/watch', (c) => c.json(s.watchers.unwatch(taskId(c))));

  app.post('/:id/restore', (c) => c.json(s.tasks.restore(taskId(c), actorFrom(c, s))));

  app.post('/:id/subtasks', async (c) => {
    const input = await parseBody(c, AddSubtasksInput);
    return c.json(s.subtasks.add(taskId(c), input, actorFrom(c, s)), 201);
  });

  /** Appends acceptance criteria (CONTRACT "Acceptance criteria"); 201 with the created ones, 409 over the cap. */
  app.post('/:id/criteria', async (c) => {
    const input = await parseBody(c, AddCriteriaInput);
    return c.json(s.criteria.add(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.put('/:id/subtasks/sync', async (c) => {
    const input = await parseBody(c, SyncSubtasksInput);
    const id = taskId(c);
    const before = new Set(s.tasks.mustGet(id).subtasks.map((st) => st.id));
    const detail = s.subtasks.sync(id, input, actorFrom(c, s), { at: originalTimestamp(c) });
    // New steps (not there before the sync) that still have no model.
    const created = detail.subtasks.filter((st) => !before.has(st.id) && st.model == null).map((st) => st.title);
    return c.json({ ...detail, ...withModelWarning(created) });
  });

  /** Comments of the task, newest first (CONTRACT "Comments"). */
  app.get('/:id/comments', (c) =>
    c.json(s.comments.list(taskId(c), parseQuery(c, ListCommentsQuery), actorFrom(c, s))),
  );

  app.post('/:id/comments', async (c) => {
    const input = await parseBody(c, AddCommentInput);
    return c.json(s.comments.add(taskId(c), input, actorFrom(c, s)).comment, 201);
  });

  app.post('/:id/notes', async (c) => {
    const input = await parseBody(c, AddNoteInput);
    return c.json(s.tasks.addNote(taskId(c), input, actorFrom(c, s), { at: originalTimestamp(c) }));
  });

  /**
   * Records a gate check (CONTRACT "Gates"): 200 with `{gateCheck, unchanged, noteEntryId}`; 404 unknown or deleted
   * task / subtask, 400 invalid body.
   */
  app.post('/:id/gate-check', async (c) => {
    const input = await parseBody(c, RecordGateCheckInput);
    return c.json(s.gates.recordCheck(c.req.param('id'), input, actorFrom(c, s)));
  });

  /**
   * Records a second-model review (CONTRACT "Gates", "Second-model review"): 200 with `{gateCheck, unchanged,
   * noteEntryId}`; 404 unknown or deleted task, 400 invalid body.
   */
  app.post('/:id/review-record', async (c) => {
    const input = await parseBody(c, ReviewRecordInput);
    return c.json(s.gates.recordReview(c.req.param('id'), input, actorFrom(c, s)));
  });

  /**
   * Records a test / lint / typecheck run (AWM-582): 201 `{check: TaskCheck, flaky: FlakyTest[]}`; `x-awm-agent-id`
   * credits the agent. 404 unknown / deleted task or a `subtaskId` that is not a live subtask of it, 400 invalid body.
   */
  app.post('/:id/checks', async (c) => {
    const input = await parseBody(c, ReportCheckInputSchema);
    return c.json(s.checks.report(taskId(c), input, actorFrom(c, s)), 201);
  });

  /** The task's reported checks, newest first; 404 unknown / deleted task. */
  app.get('/:id/checks', (c) => c.json(s.checks.list(taskId(c))));

  /** Previous versions of the task's notes (or of one subtask's with `?subtaskId=`), newest first. */
  app.get('/:id/note-versions', (c) => {
    const { subtaskId } = parseQuery(c, ListNoteVersionsQuery);
    return c.json(s.noteVersions.list(taskId(c), subtaskId));
  });

  /** Note entries of the task, newest first (`?subtaskId=&before=&limit=`); CONTRACT "Note entries". */
  app.get('/:id/note-entries', (c) => c.json(s.noteEntries.list(taskId(c), parseQuery(c, ListNoteEntriesQuery))));

  /** Document metas of the task, or of one subtask with `?subtaskId=`; CONTRACT "Documents". */
  app.get('/:id/documents', (c) => {
    const { subtaskId } = parseQuery(c, ListDocumentsQuery);
    return c.json(s.documents.list(taskId(c), subtaskId));
  });

  /** Attaches a Markdown document: 201 for a new document or version, 200 with `unchanged: true` for identical content. */
  app.post('/:id/documents', async (c) => {
    const input = await parseBody(c, AttachDocumentInput);
    const result = s.documents.attach(taskId(c), input, actorFrom(c, s));
    return c.json(result, result.unchanged ? 200 : 201);
  });

  /** Appends linked files/commits to the task or one of its subtasks; returns the TaskDetail. */
  app.post('/:id/links', async (c) => {
    const input = await parseBody(c, AddLinksInput);
    const id = taskId(c);
    const { warnings } = s.tasks.addLinks(id, input, actorFrom(c, s), {
      at: originalTimestamp(c),
      commitMetaSource: 'plugin',
    });
    const detail = s.tasks.mustGet(id);
    const result: TaskDetailWithWarnings = warnings?.length ? { ...detail, warnings } : detail;
    return c.json(result);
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
