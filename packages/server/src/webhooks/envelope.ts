import type { Activity, Project, WebhookEnvelope } from '@awm/shared';
import { RESTORE_AFFECTED_TASKS_MAX, StatusSchema, WEBHOOK_LIMITS } from '@awm/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { subtasks, tasks } from '../db/schema.js';
import { withoutUndoData } from '../services/activity.js';
import type { NotificationEvent, Recipient } from '../services/notifications.js';

/** Copy of `value` with every string longer than `max` cut to `max` chars (ending in `…`). */
export function truncateStrings(value: unknown, max: number = WEBHOOK_LIMITS.envelopeStringMax, depth = 0): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => truncateStrings(v, max, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncateStrings(v, max, depth + 1)]));
}

/** UI link: the task page, else the project page; null without a public URL. */
export function uiUrl(publicUrl: string | null | undefined, projectId: string, taskId?: string | null): string | null {
  if (!publicUrl) return null;
  const base = publicUrl.replace(/\/+$/, '');
  const project = `${base}/projects/${encodeURIComponent(projectId)}`;
  return taskId ? `${project}/tasks/${encodeURIComponent(taskId)}` : project;
}

/** Keeps the serialised envelope within WEBHOOK_LIMITS.envelopeMaxBytes by dropping `data` when needed. */
function capSize(env: WebhookEnvelope): WebhookEnvelope {
  if (Buffer.byteLength(JSON.stringify(env)) <= WEBHOOK_LIMITS.envelopeMaxBytes) return env;
  return { ...env, data: { truncated: true } };
}

/** Keys of a `project.restored` row a webhook gets (ProjectRestoredWebhookData): never `backupPath` (a local server path). */
const RESTORED_WEBHOOK_KEYS = [
  'at',
  'changes',
  'tasks',
  'subtasks',
  'counts',
  'affectedTasks',
  'affectedTasksTotal',
] as const;

/**
 * `data` of an activity row's envelope: the payload without undo data; a `project.restored` row is cut to its summary
 * (whitelisted keys, `affectedTasks` capped at RESTORE_AFFECTED_TASKS_MAX), so the backup path and anything internal
 * added later stay out.
 */
export function webhookData(row: Pick<Activity, 'type' | 'payload'>): Record<string, unknown> {
  const data = withoutUndoData(row.payload);
  if (row.type !== 'project.restored') return data;
  const out: Record<string, unknown> = {};
  for (const k of RESTORED_WEBHOOK_KEYS) if (Object.hasOwn(data, k)) out[k] = data[k];
  if (Array.isArray(out.affectedTasks)) out.affectedTasks = out.affectedTasks.slice(0, RESTORE_AFFECTED_TASKS_MAX);
  return out;
}

const titleFrom = (payload: Record<string, unknown>) => (typeof payload.title === 'string' ? payload.title : null);

/**
 * Envelope v1 of an activity row (CONTRACT "Webhooks"): current task / subtask title and status, read in the
 * activity's own transaction. A deleted task or subtask (in the trash, or purged by now) keeps its id with its
 * title (the payload title once purged, if any) and `status: null`; a subtask of a trashed task counts as deleted.
 */
export function buildEnvelope(
  db: Db,
  row: Activity,
  project: Pick<Project, 'id' | 'name'>,
  publicUrl: string | null,
): WebhookEnvelope {
  let task: WebhookEnvelope['task'] = null;
  let subtask: WebhookEnvelope['subtask'] = null;
  let taskDeleted = false;
  if (row.taskId) {
    const t = db
      .select({ title: tasks.title, status: tasks.status, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .get();
    const fallback = row.subtaskId ? null : titleFrom(row.payload);
    taskDeleted = !t || t.deletedAt !== null;
    task =
      t && !t.deletedAt
        ? { id: row.taskId, title: t.title, status: StatusSchema.parse(t.status) }
        : { id: row.taskId, title: t?.title ?? fallback ?? '(deleted task)', status: null };
  }
  if (row.subtaskId) {
    const s = db
      .select({ title: subtasks.title, status: subtasks.status, deletedAt: subtasks.deletedAt })
      .from(subtasks)
      .where(eq(subtasks.id, row.subtaskId))
      .get();
    subtask =
      s && !s.deletedAt && !taskDeleted
        ? { id: row.subtaskId, title: s.title, status: StatusSchema.parse(s.status) }
        : { id: row.subtaskId, title: s?.title ?? titleFrom(row.payload) ?? '(deleted subtask)', status: null };
  }
  return capSize({
    version: 1,
    event: row.type as WebhookEnvelope['event'],
    activityId: row.id,
    occurredAt: row.createdAt,
    project: { id: project.id, name: project.name },
    task,
    subtask,
    agent: row.agentId ? { id: row.agentId, name: row.agentName ?? row.agentId } : null,
    data: truncateStrings(webhookData(row)) as Record<string, unknown>,
    url: uiUrl(publicUrl, project.id, row.taskId),
  });
}

/** Envelope of a "Send test" delivery (`event: 'ping'`). */
export function pingEnvelope(
  project: Pick<Project, 'id' | 'name'>,
  publicUrl: string | null,
  at: string,
): WebhookEnvelope {
  return {
    version: 1,
    event: 'ping',
    activityId: null,
    occurredAt: at,
    project: { id: project.id, name: project.name },
    task: null,
    subtask: null,
    agent: null,
    data: { message: 'AWM test' },
    url: uiUrl(publicUrl, project.id),
  };
}

/** What a `project.digest` delivery carries in `data` (the structured report stays behind the REST endpoint). */
export interface DigestDeliveryData {
  since: string;
  until: string;
  /** `reviewFindings` = the board review's total (0 when the project has no review settings). */
  counts: {
    closed: number;
    opened: number;
    blocked: number;
    openQuestions: number;
    orphaned: number;
    inReview: number;
    overdue: number;
    reviewFindings: number;
  };
  markdown: string;
}

/** Envelope of a `project.digest` delivery (CONTRACT "Project digest"); no activity row, no task. */
export function digestEnvelope(
  project: Pick<Project, 'id' | 'name'>,
  publicUrl: string | null,
  at: string,
  data: DigestDeliveryData,
): WebhookEnvelope {
  return capSize({
    version: 1,
    event: 'project.digest',
    activityId: null,
    occurredAt: at,
    project: { id: project.id, name: project.name },
    task: null,
    subtask: null,
    agent: null,
    data: { ...data },
    url: uiUrl(publicUrl, project.id),
  });
}

/**
 * Envelope of a `notification` delivery to a personal webhook (CONTRACT "Watchers and notifications"): the routed
 * notification for its recipient. `activityId` = the activity row behind it (null for other producers).
 */
export function notificationEnvelope(
  db: Db,
  project: Pick<Project, 'id' | 'name'>,
  publicUrl: string | null,
  at: string,
  recipient: Pick<Recipient, 'userId' | 'userName' | 'reason'>,
  event: NotificationEvent,
): WebhookEnvelope {
  let task: WebhookEnvelope['task'] = null;
  let subtask: WebhookEnvelope['subtask'] = null;
  if (event.taskId) {
    const t = db
      .select({ title: tasks.title, status: tasks.status, deletedAt: tasks.deletedAt })
      .from(tasks)
      .where(eq(tasks.id, event.taskId))
      .get();
    if (t) task = { id: event.taskId, title: t.title, status: t.deletedAt ? null : StatusSchema.parse(t.status) };
  }
  if (event.subtaskId) {
    const st = db
      .select({ title: subtasks.title, status: subtasks.status, deletedAt: subtasks.deletedAt })
      .from(subtasks)
      .where(eq(subtasks.id, event.subtaskId))
      .get();
    if (st)
      subtask = { id: event.subtaskId, title: st.title, status: st.deletedAt ? null : StatusSchema.parse(st.status) };
  }
  return capSize({
    version: 1,
    event: 'notification',
    activityId: event.activityId ?? null,
    occurredAt: at,
    project: { id: project.id, name: project.name },
    task,
    subtask,
    agent: event.actor.agentId ? { id: event.actor.agentId, name: event.actor.agentName ?? event.actor.agentId } : null,
    data: truncateStrings({
      kind: event.kind,
      title: event.title,
      body: event.body,
      reason: recipient.reason,
      recipient: { id: recipient.userId, name: recipient.userName },
    }) as Record<string, unknown>,
    url: uiUrl(publicUrl, project.id, event.taskId ?? null),
  });
}
