import {
  ArchiveDoneInput,
  BulkDeleteTasksInput,
  BulkUpdateTasksInput,
  ChangesQuery,
  CreateAppTypeInput,
  CreateDecisionInput,
  CreateFieldInput,
  CreateLabelInput,
  CreateMilestoneInput,
  CreateProjectInput,
  CreateScheduleInput,
  CreateSprintInput,
  CreateTasksBody,
  CreateTemplateInput,
  CreateViewInput,
  CreateWebhookInput,
  DigestQuery,
  ExportQuery,
  ExportTasksQuery,
  ImportRequest,
  ListAgentsQuery,
  ListDecisionsQuery,
  ListFieldsQuery,
  ListFlakyTestsQuery,
  ListHandoffsQuery,
  ListMessagesQuery,
  ListQuestionsQuery,
  MetricsQuery,
  MilestonesPageQuerySchema,
  ProjectActivityQuerySchema,
  RemoteImportRequest,
  RestoreBoardInput,
  ReviewQuery,
  resolveMetricsWindow,
  resolveTimelineWindow,
  SESSION_GAP_MS,
  SendDigestInput,
  SetProjectDigestInput,
  SetProjectMemberInput,
  SetProjectNotesInput,
  SetProjectVisibilityInput,
  SetReviewSettingsInput,
  TaskIndexQuerySchema,
  TaskListQuerySchema,
  TaskPageQuerySchema,
  TimelineQuery,
  TimeTravelQuery,
  UpdateProjectInput,
  UpdateViewInput,
} from '@awm/shared';
import { Hono } from 'hono';
import { stream } from 'hono/streaming';
import { ForbiddenError } from '../../errors.js';
import { renderChangelogMarkdown } from '../../services/changelog-markdown.js';
import { renderDigestMarkdown } from '../../services/digest-markdown.js';
import type { Actor, Services } from '../../services/index.js';
import { unmodelled, withModelWarning } from '../../services/model-warning.js';
import { renderReviewMarkdown } from '../../services/review-markdown.js';
import { AGENT_HEADER, actorFrom } from '../actor.js';
import { canAdminRequest, isLocalRequest } from '../auth.js';
import { ValidationError } from '../errors.js';
import { parseBody, parseQuery } from '../validate.js';
import { contentDisposition } from './documents.js';
import { TipsQuery } from './tips.js';

export function projectRoutes(s: Services) {
  const app = new Hono();

  /** Only the projects the caller sees (CONTRACT "Project access"). */
  app.get('/', (c) => c.json(s.access.filterVisible(s.projects.list())));

  // The projects service has no agents dependency, so the acting agent's lastSeenAt is refreshed here.
  const touch = (actor: Actor) => {
    if (actor?.agentId) s.agents.touch(actor.agentId);
  };

  app.post('/', async (c) => {
    const input = await parseBody(c, CreateProjectInput);
    const actor = actorFrom(c, s);
    const project = s.projects.create(input, actor);
    touch(actor);
    return c.json(project, 201);
  });

  app.get('/:id', (c) => c.json(s.projects.mustGet(c.req.param('id'))));

  /** Visibility, members and what the caller may do (CONTRACT "Project access"). */
  app.get('/:id/access', (c) => c.json(s.access.get(c.req.param('id'))));

  /** Open / restricted: 403 for a non-owner, 409 restricted without an active owner. */
  app.patch('/:id/access', async (c) => {
    const { visibility } = await parseBody(c, SetProjectVisibilityInput);
    return c.json(s.access.setVisibility(c.req.param('id'), visibility, actorFrom(c, s)));
  });

  /** Grant or change a role (idempotent); 400 viewer as owner / deactivated user, 404 user, 409 last owner. */
  app.put('/:id/members/:userId', async (c) => {
    const { role } = await parseBody(c, SetProjectMemberInput);
    return c.json(s.access.setMember(c.req.param('id'), c.req.param('userId'), role, actorFrom(c, s)));
  });

  /** 404 when not a member, 409 for the last active owner of a restricted project. */
  app.delete('/:id/members/:userId', (c) =>
    c.json(s.access.removeMember(c.req.param('id'), c.req.param('userId'), actorFrom(c, s))),
  );

  app.patch('/:id', async (c) => {
    const input = await parseBody(c, UpdateProjectInput);
    const actor = actorFrom(c, s);
    // Any agent header (even an unknown id) counts as an agent for the admin-only gate commands.
    const agentRequest = !!c.req.header(AGENT_HEADER)?.trim();
    const project = s.projects.update(c.req.param('id'), input, actor, { agentRequest, local: isLocalRequest(c) });
    touch(actor);
    return c.json(project);
  });

  /** Full project notes (ProjectNotes); version 0 / notes null when never written. */
  app.get('/:id/notes', (c) => c.json(s.projects.getNotes(c.req.param('id'))));

  /** Replace (default) or append; a stale baseVersion or an append past the cap is a 409. */
  app.put('/:id/notes', async (c) => {
    const input = await parseBody(c, SetProjectNotesInput);
    const actor = actorFrom(c, s);
    const notes = s.projects.setNotes(c.req.param('id'), input, actor);
    touch(actor);
    return c.json(notes);
  });

  /** Task templates of the project, by name (CONTRACT "Task templates"). */
  app.get('/:id/templates', (c) => c.json(s.templates.list(c.req.param('id'))));

  app.post('/:id/templates', async (c) => {
    const input = await parseBody(c, CreateTemplateInput);
    return c.json(s.templates.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** Milestones of the project, by name, with task counts (CONTRACT "Milestones"). */
  app.get('/:id/milestones', (c) => c.json(s.milestones.list(c.req.param('id'))));

  /** One page of the milestones (MilestonesPage, CONTRACT "Pagination"); 404 unknown project. */
  app.get('/:id/milestones/page', (c) => {
    const query = parseQuery(c, MilestonesPageQuerySchema);
    return c.json(s.milestones.page(c.req.param('id'), query));
  });

  /** Sprints of the project with stats: active, planned, completed (CONTRACT "Sprints"). */
  app.get('/:id/sprints', (c) => c.json(s.sprints.list(c.req.param('id'))));

  app.post('/:id/sprints', async (c) => {
    const input = await parseBody(c, CreateSprintInput);
    return c.json(s.sprints.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.post('/:id/milestones', async (c) => {
    const input = await parseBody(c, CreateMilestoneInput);
    return c.json(s.milestones.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** Recurring-task schedules of the project, by name (CONTRACT "Recurring tasks"). */
  app.get('/:id/schedules', (c) => c.json(s.schedules.list(c.req.param('id'))));

  app.post('/:id/schedules', async (c) => {
    const input = await parseBody(c, CreateScheduleInput);
    return c.json(s.schedules.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** The decision log by number, optionally one status / one task's (CONTRACT "Decision log"); 404 unknown project. */
  app.get('/:id/decisions', (c) =>
    c.json(s.decisions.list(c.req.param('id'), parseQuery(c, ListDecisionsQuery), actorFrom(c, s))),
  );

  app.post('/:id/decisions', async (c) => {
    const input = await parseBody(c, CreateDecisionInput);
    return c.json(s.decisions.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** Labels of the project, by name, with live task counts (CONTRACT "Labels"). */
  /** Custom field definitions of the project in position order (CONTRACT "Custom fields"). */
  app.get('/:id/fields', (c) => c.json(s.fields.list(c.req.param('id'), parseQuery(c, ListFieldsQuery))));

  app.post('/:id/fields', async (c) => {
    const input = await parseBody(c, CreateFieldInput);
    return c.json(s.fields.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.get('/:id/labels', (c) => c.json(s.labels.list(c.req.param('id'))));

  /** The project's flaky tests (passed only on a retry), most retried first; `?limit=` 1..200 (default 50). */
  app.get('/:id/flaky-tests', (c) => c.json(s.checks.listFlaky(c.req.param('id'), parseQuery(c, ListFlakyTestsQuery))));

  app.post('/:id/labels', async (c) => {
    const input = await parseBody(c, CreateLabelInput);
    return c.json(s.labels.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** App types (CONTRACT "App types"): list with direct task / milestone counts, create. */
  app.get('/:id/app-types', (c) => c.json(s.appTypes.list(c.req.param('id'))));

  app.post('/:id/app-types', async (c) => {
    const input = await parseBody(c, CreateAppTypeInput);
    return c.json(s.appTypes.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  /** Who can be @mentioned in the project (CONTRACT "Comments"). */
  app.get('/:id/mentionables', (c) => c.json(s.comments.mentionables(c.req.param('id'))));

  /** Saved filter views of the project, by name (CONTRACT "Saved views"). */
  app.get('/:id/views', (c) => c.json(s.views.list(c.req.param('id'))));

  app.post('/:id/views', async (c) => {
    const input = await parseBody(c, CreateViewInput);
    return c.json(s.views.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.patch('/:id/views/:viewId', async (c) => {
    const input = await parseBody(c, UpdateViewInput);
    return c.json(s.views.update(c.req.param('id'), c.req.param('viewId'), input, actorFrom(c, s)));
  });

  app.delete('/:id/views/:viewId', (c) => {
    s.views.delete(c.req.param('id'), c.req.param('viewId'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** Outgoing webhooks of the project, by creation time (CONTRACT "Webhooks"). */
  app.get('/:id/webhooks', (c) => c.json(s.webhooks.list(c.req.param('id'))));

  app.post('/:id/webhooks', async (c) => {
    const input = await parseBody(c, CreateWebhookInput);
    return c.json(s.webhooks.create(c.req.param('id'), input, actorFrom(c, s)), 201);
  });

  app.get('/:id/tasks', (c) => {
    const { view, ...filter } = parseQuery(c, TaskListQuerySchema);
    return c.json(s.tasks.list(c.req.param('id'), filter, view));
  });

  /** One page of the filtered list (TaskPage, CONTRACT "Pagination"); 400 bad query / cursor, 404 unknown project. */
  app.get('/:id/tasks/page', (c) => {
    return c.json(s.tasks.page(c.req.param('id'), parseQuery(c, TaskPageQuerySchema)));
  });

  /** Ids / titles / statuses and counts of the project's tasks (TaskIndex, CONTRACT "Pagination"). */
  app.get('/:id/tasks/index', (c) => {
    const { includeArchived } = parseQuery(c, TaskIndexQuerySchema);
    return c.json(s.tasks.index(c.req.param('id'), includeArchived));
  });

  /**
   * Bulk create (CONTRACT "Bulk create"): all tasks in one transaction, `blockedBy` may use batch `key`s. Like
   * `POST /api/tasks`, only a verified `x-awm-agent-id` header assigns the tasks to that agent.
   */
  app.post('/:id/tasks/bulk', async (c) => {
    const { tasks } = await parseBody(c, CreateTasksBody);
    const actor = actorFrom(c, s);
    const input = { projectId: c.req.param('id'), tasks, ...(actor ? { agentId: actor.agentId } : {}) };
    const result = s.tasks.createMany(input, actor);
    return c.json({ ...result, ...withModelWarning(tasks.flatMap((t) => unmodelled(t.subtasks))) }, 201);
  });

  /** Bulk update (CONTRACT "Bulk update"): `{ids, patch}`, all or nothing; returns `{changed}`. */
  app.patch('/:id/tasks/bulk', async (c) => {
    const input = await parseBody(c, BulkUpdateTasksInput);
    return c.json(s.tasks.bulkUpdate(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Bulk delete (CONTRACT "Bulk update"): `{ids}` to the trash, all or nothing; returns `{changed}`. */
  app.post('/:id/tasks/bulk-delete', async (c) => {
    const input = await parseBody(c, BulkDeleteTasksInput);
    return c.json(s.tasks.bulkDelete(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** The project's trash (CONTRACT "Soft delete"): deleted tasks and deleted subtasks of live tasks, newest first. */
  app.get('/:id/trash', (c) => c.json(s.tasks.trash(c.req.param('id'))));

  /** Badge counts (CONTRACT "Soft delete"): trash, archived and live tasks per status, no rows. */
  app.get('/:id/counts', (c) => c.json(s.tasks.counts(c.req.param('id'))));

  /** Relations between live tasks of the project (CONTRACT "Task relations"; the Graph tab), oldest first. */
  app.get('/:id/relations', (c) => c.json(s.relations.forProject(c.req.param('id'))));

  /** Archives the project's done tasks untouched for `olderThanDays` days (0 = all); returns { archived }. */
  app.post('/:id/archive-done', async (c) => {
    const { olderThanDays } = await parseBody(c, ArchiveDoneInput);
    return c.json(s.tasks.archiveDone({ projectId: c.req.param('id'), olderThanDays }, actorFrom(c, s)));
  });

  app.get('/:id/questions', (c) => {
    const { status } = parseQuery(c, ListQuestionsQuery);
    return c.json(s.questions.listForProject(c.req.param('id'), status));
  });

  /** All messages of the project (direct ones included), newest first. */
  app.get('/:id/messages', (c) => {
    const { limit } = parseQuery(c, ListMessagesQuery);
    return c.json(s.messages.listForProject(c.req.param('id'), limit));
  });

  /** Latest task handoffs (HandoffBrief[]), newest first; used by the plugin's SessionStart hook. */
  app.get('/:id/handoffs', (c) => {
    const { limit } = parseQuery(c, ListHandoffsQuery);
    return c.json(s.tasks.recentHandoffs(c.req.param('id'), limit));
  });

  app.get('/:id/agents', (c) => {
    const id = c.req.param('id');
    const { includeRemoved } = parseQuery(c, ListAgentsQuery);
    s.projects.mustGet(id);
    return c.json(s.agents.list(id, { includeRemoved }));
  });

  /** Derived metrics (CONTRACT "Metrics"); read-only. 400 bad window / weeks, 404 unknown project. */
  app.get('/:id/metrics', (c) => {
    const query = parseQuery(c, MetricsQuery);
    const nowMs = Date.now();
    const window = resolveMetricsWindow(query, nowMs);
    if ('error' in window) throw new ValidationError([{ code: 'custom', path: ['from'], message: window.error }]);
    const { includeSubtasks, includeArchived, weeks } = query;
    return c.json(
      s.metrics.forProject(c.req.param('id'), { ...window, includeSubtasks, includeArchived, weeks }, nowMs),
    );
  });

  /** Per-agent sessions for a Gantt view (CONTRACT "Session timeline"); read-only. 400 bad window, 404 unknown project. */
  app.get('/:id/timeline', (c) => {
    const query = parseQuery(c, TimelineQuery);
    const nowMs = Date.now();
    const window = resolveTimelineWindow(query, nowMs);
    if ('error' in window) throw new ValidationError([{ code: 'custom', path: ['from'], message: window.error }]);
    const gapMs = query.gapMin !== undefined ? query.gapMin * 60_000 : SESSION_GAP_MS;
    return c.json(s.timeline.get(c.req.param('id'), { ...window, gapMs }, nowMs));
  });

  /** The board at `?at=` with its difference to now and the restore preview (CONTRACT "Time travel"); read-only. */
  app.get('/:id/time-travel', (c) => {
    const { at } = parseQuery(c, TimeTravelQuery);
    return c.json(s.timeTravel.board(c.req.param('id'), at));
  });

  /**
   * Restores the project's tasks and subtasks to `?at=` (CONTRACT "Time travel"): body `{token}` from the preview;
   * a stale token or nothing to restore is 409. UI only: there is no MCP tool.
   */
  app.post('/:id/restore', async (c) => {
    const { at } = parseQuery(c, TimeTravelQuery);
    const { token } = await parseBody(c, RestoreBoardInput);
    return c.json(await s.timeTravel.restore(c.req.param('id'), at, token));
  });

  /** Changelog of done tasks (CONTRACT "Changelog export"); read-only. 400 bad query, 404 unknown project. */
  app.get('/:id/export', (c) => {
    const { format, since, until, includeSubtasks, includeArchived } = parseQuery(c, ExportQuery);
    const changelog = s.changelog.build(c.req.param('id'), { since, until, includeSubtasks, includeArchived });
    if (format === 'md') {
      return c.body(renderChangelogMarkdown(changelog), 200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }
    c.header('Cache-Control', 'no-store');
    return c.json(changelog);
  });

  /**
   * Full task export, streamed (CONTRACT "Export and import"); read-only. 400 bad query, 404 unknown project (answered
   * before any byte is sent). Not served over the WebSocket.
   */
  app.get('/:id/export/tasks', (c) => {
    const { format, scope, includeArchived, documents } = parseQuery(c, ExportTasksQuery);
    const opts = { scope, includeArchived, documents };
    const resolved = s.projectExport.refs(c.req.param('id'), opts);
    const slug = resolved.project.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'project';
    const day = new Date().toISOString().slice(0, 10);
    c.header('Content-Type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
    c.header('Content-Disposition', contentDisposition(`${slug}-${scope}-${day}.${format}`));
    c.header('Cache-Control', 'no-store');
    return stream(c, async (out) => {
      for (const piece of s.projectExport.chunks(resolved.project.id, format, opts, resolved)) {
        if (out.aborted) return;
        await out.write(piece);
      }
    });
  });

  /**
   * Task import (CONTRACT "Export and import"): `{source, content, dryRun, options}` -> 200 `ImportResult` for both
   * modes. 400 unreadable file / row errors on a real run, 404 unknown project, 409 service rule (label cap, cycle),
   * 413 over `AWM_IMPORT_MAX_BYTES` (the body limit of this path).
   */
  app.post('/:id/import', async (c) => {
    const input = await parseBody(c, ImportRequest);
    return c.json(s.projectImport.run(c.req.param('id'), input, actorFrom(c, s)));
  });

  /**
   * Remote import (CONTRACT "Export and import" -> "Remote import"): pulls a project's export from another AWM and
   * imports it. 200 `RemoteImportResult` (dry run and real run), 400 bad / blocked URL, unknown or ambiguous remote
   * project, export over the cap, row errors (real run), 404 unknown local project, 409 service rule, 502 remote
   * unreachable / token rejected / redirect / not an AWM.
   */
  app.post('/:id/import/remote', async (c) => {
    // The server fetches an admin-chosen loopback / LAN URL: admin (or the local owner with auth off) only.
    if (!canAdminRequest(c)) throw new ForbiddenError('Forbidden: only an admin can run a remote import');
    const input = await parseBody(c, RemoteImportRequest);
    return c.json(await s.projectImport.runRemote(c.req.param('id'), input, actorFrom(c, s)));
  });

  /** Periodic digest report (CONTRACT "Project digest"); read-only. 400 bad query, 404 unknown project. */
  app.get('/:id/digest', (c) => {
    const { format, since, until } = parseQuery(c, DigestQuery);
    const digest = s.digest.build(c.req.param('id'), { since, until });
    c.header('Cache-Control', 'no-store');
    if (format === 'md')
      return c.body(renderDigestMarkdown(digest), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    return c.json(digest);
  });

  /** What changed since `since` (CONTRACT "Change summary"); read-only. 400 bad `since`, 404 unknown project. */
  app.get('/:id/changes', (c) => {
    const { since } = parseQuery(c, ChangesQuery);
    c.header('Cache-Control', 'no-store');
    return c.json(s.digest.changes(c.req.param('id'), since === undefined ? {} : { since }));
  });

  /** Daily Features tips reports of the project, newest day first (CONTRACT "Features tips"). 400 bad `days`, 404 unknown project. */
  app.get('/:id/tips', (c) => {
    const { days } = parseQuery(c, TipsQuery);
    return c.json({ reports: s.tips.list(c.req.param('id'), days === undefined ? {} : { days }) });
  });

  /** The project's digest schedule; `null` = disabled. */
  app.get('/:id/digest-settings', (c) => c.json(s.digest.getSettings(c.req.param('id'))));

  /** Why the digest is off after its webhook was deleted; `null` = nothing to show. */
  app.get('/:id/digest-notice', (c) => c.json(s.digest.getNotice(c.req.param('id'))));

  app.delete('/:id/digest-notice', (c) => {
    s.digest.dismissNotice(c.req.param('id'));
    return c.body(null, 204);
  });

  app.put('/:id/digest-settings', async (c) => {
    const input = await parseBody(c, SetProjectDigestInput);
    return c.json(s.digest.setSettings(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id/digest-settings', (c) => {
    s.digest.clearSettings(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** "Send now": queues a `project.digest` delivery (the WebhookDelivery, status pending). 409 without a usable webhook. */
  app.post('/:id/digest/send', async (c) => {
    const input = await parseBody(c, SendDigestInput);
    return c.json(s.digest.sendNow(c.req.param('id'), input), 202);
  });

  /** Board review report (CONTRACT "Board review"); read-only, query thresholds override the stored ones. 400 / 404. */
  app.get('/:id/review', (c) => {
    const { format, ...overrides } = parseQuery(c, ReviewQuery);
    const report = s.review.build(c.req.param('id'), overrides);
    c.header('Cache-Control', 'no-store');
    if (format === 'md')
      return c.body(renderReviewMarkdown(report), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    return c.json(report);
  });

  /** The project's review settings (defaults with `enabled: false` when none are stored). */
  app.get('/:id/review-settings', (c) => c.json(s.review.getSettings(c.req.param('id'))));

  app.put('/:id/review-settings', async (c) => {
    const input = await parseBody(c, SetReviewSettingsInput);
    return c.json(s.review.setSettings(c.req.param('id'), input, actorFrom(c, s)));
  });

  app.delete('/:id/review-settings', (c) => {
    s.review.clearSettings(c.req.param('id'), actorFrom(c, s));
    return c.body(null, 204);
  });

  /** "Run now": `{report, messageId}`; stores the result and posts the project message when there are findings. */
  app.post('/:id/review/run', (c) => c.json(s.review.runNow(c.req.param('id'), actorFrom(c, s))));

  /** Newest first; `before` = an activity id of the project (400 when it is not one): only older entries. */
  app.get('/:id/activity', (c) => {
    const { limit, before } = parseQuery(c, ProjectActivityQuerySchema);
    const id = c.req.param('id');
    s.projects.mustGet(id);
    return c.json(s.activity.listForProject(id, limit, before));
  });

  return app;
}
