import { z } from 'zod';
import type { ActivityHint, ServerEvent, Status } from './index.js';

/**
 * Notification rules shared by the browser (desktop notifications from the SSE stream, `web/lib/inbox/notify.ts`) and the
 * server (Web Push, CONTRACT "Web Push"): which `activity.added` events notify, under which kind, with which text.
 */

export const NOTIFY_KINDS = ['needsInput', 'blocked', 'done', 'inReview', 'agentRegistered', 'orphaned', 'agentStale'] as const;
export const NotifyKindSchema = z.enum(NOTIFY_KINDS);
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export const NOTIFY_KIND_LABELS: Record<NotifyKind, string> = {
  needsInput: 'Needs input (agent asked a question)',
  blocked: 'Task or subtask blocked',
  done: 'Task done',
  inReview: 'Task ready for review',
  agentRegistered: 'New agent registered',
  orphaned: 'Task orphaned (its agent went stale)',
  agentStale: 'Agent went stale',
};

interface Rule {
  type: ActivityHint['type'];
  /** Required new status (`*.status_changed`). */
  status?: Status;
  kind: NotifyKind;
  title: string;
  /** Title of a coalesced burst of `n` items. */
  plural: (n: number) => string;
  /** What one item is called in a coalesced body. */
  item: (h: ActivityHint) => string;
  /** Extra condition on the hint. */
  when?: (h: ActivityHint) => boolean;
}

const taskLine = (h: ActivityHint) => (h.subtaskTitle ? `${h.title ?? 'Task'} / ${h.subtaskTitle}` : (h.title ?? 'Task'));

/** One row per notified (activity type, status); first match wins. */
export const NOTIFY_RULES: readonly Rule[] = [
  {
    type: 'question.asked',
    kind: 'needsInput',
    title: 'Needs input',
    plural: (n) => `${n} questions need input`,
    item: (h) => h.question ?? taskLine(h),
  },
  {
    type: 'task.status_changed',
    status: 'blocked',
    kind: 'blocked',
    title: 'Task blocked',
    plural: (n) => `${n} tasks blocked`,
    item: taskLine,
  },
  {
    type: 'subtask.status_changed',
    status: 'blocked',
    kind: 'blocked',
    title: 'Subtask blocked',
    plural: (n) => `${n} subtasks blocked`,
    item: (h) => h.subtaskTitle ?? 'Subtask',
  },
  {
    type: 'task.status_changed',
    status: 'done',
    kind: 'done',
    title: 'Task done',
    plural: (n) => `${n} tasks done`,
    item: taskLine,
  },
  {
    type: 'task.status_changed',
    status: 'in_review',
    kind: 'inReview',
    title: 'Ready for review',
    plural: (n) => `${n} tasks ready for review`,
    item: taskLine,
  },
  {
    type: 'agent.registered',
    kind: 'agentRegistered',
    title: 'New agent',
    plural: (n) => `${n} new agents`,
    item: (h) => h.agentName ?? 'agent',
    when: (h) => h.isNew === true,
  },
  {
    type: 'task.orphaned',
    kind: 'orphaned',
    title: 'Task orphaned',
    plural: (n) => `${n} tasks orphaned`,
    item: taskLine,
  },
  {
    type: 'agent.stale',
    kind: 'agentStale',
    title: 'Agent stale',
    plural: (n) => `${n} agents stale`,
    item: (h) => h.agentName ?? 'agent',
  },
];

export interface NotificationSpec {
  kind: NotifyKind;
  title: string;
  body: string;
  /** Same tag in two tabs -> the browser shows one notification. */
  tag: string;
  /** In-app path opened on click. */
  url: string;
  /** Specs with the same key that arrive close together are merged (`kind|taskId`, or `kind|projectId`). */
  groupKey: string;
  /** Short text of this item, used in a merged body. */
  item: string;
  /** Title for `n` merged items. */
  plural: (n: number) => string;
}

export interface ClassifyOptions {
  /** Project name to show in the body (omitted if unknown). */
  projectName?: string;
}

const enc = encodeURIComponent;

/** In-app path of a notification: the task page, else the project (same paths as `web/lib/hrefs.ts`). */
export function notifyPath(projectId: string, taskId?: string): string {
  const project = `/projects/${enc(projectId)}`;
  return taskId ? `${project}/tasks/${enc(taskId)}` : project;
}

/** Whether `ev` deserves a notification, and its text. UI-originated changes (`agentName` null) never do. */
export function classify(ev: ServerEvent, opts: ClassifyOptions = {}): NotificationSpec | null {
  const h = ev.activity;
  if (ev.type !== 'activity.added' || !h || h.agentName === null) return null;
  const rule = NOTIFY_RULES.find((r) => r.type === h.type && (r.status === undefined || r.status === h.status) && (!r.when || r.when(h)));
  if (!rule) return null;

  let main: string;
  let by: string;
  switch (h.type) {
    case 'question.asked':
      main = h.question ? `${taskLine(h)}: ${h.question}` : taskLine(h);
      by = `asked by ${h.agentName}`;
      break;
    case 'agent.registered':
      main = `${h.agentName} joined`;
      by = '';
      break;
    case 'agent.stale':
      main = `${h.agentName} stopped responding`;
      by = '';
      break;
    case 'task.orphaned':
      main = taskLine(h);
      by = `${h.agentName} went stale`;
      break;
    default:
      main = taskLine(h);
      by = `by ${h.agentName}`;
  }
  const meta = [by, opts.projectName].filter(Boolean).join(' · ');
  return {
    kind: rule.kind,
    title: rule.title,
    body: meta ? `${main}\n${meta}` : main,
    tag: `awm-${h.id}`,
    url: notifyPath(ev.projectId, ev.taskId),
    groupKey: `${rule.kind}|${ev.taskId ?? ev.projectId}`,
    item: rule.item(h),
    plural: rule.plural,
  };
}

// ---------------------------------------------------------------------------
// Web Push (CONTRACT "Web Push")
// ---------------------------------------------------------------------------

/** Max length of a push endpoint URL. */
export const PUSH_ENDPOINT_MAX = 2000;

/** `GET /api/push`: whether the server sends Web Push, and the VAPID public key (base64url) for `pushManager.subscribe`. */
export const PushConfigSchema = z.object({
  enabled: z.boolean(),
  publicKey: z.string().nullable(),
});
export type PushConfig = z.infer<typeof PushConfigSchema>;

const PushEndpoint = z
  .url({ protocol: /^https$/ })
  .max(PUSH_ENDPOINT_MAX);

/** `POST /api/push/subscriptions`: a browser `PushSubscription.toJSON()` plus the kinds to send (upsert by endpoint). */
export const PushSubscribeInput = z.object({
  endpoint: PushEndpoint,
  keys: z.object({
    p256dh: z.string().min(1).max(200),
    auth: z.string().min(1).max(100),
  }),
  kinds: z.array(NotifyKindSchema).max(NOTIFY_KINDS.length),
});
export type PushSubscribeInput = z.infer<typeof PushSubscribeInput>;

/** `POST /api/push/unsubscribe` and `POST /api/push/test`: the subscription by its endpoint. */
export const PushEndpointInput = z.object({ endpoint: PushEndpoint });
export type PushEndpointInput = z.infer<typeof PushEndpointInput>;

/** A stored subscription as the API returns it (the keys stay write-only). */
export const PushSubscriptionInfoSchema = z.object({
  id: z.string(),
  endpoint: z.string(),
  kinds: z.array(NotifyKindSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastSuccessAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type PushSubscriptionInfo = z.infer<typeof PushSubscriptionInfoSchema>;

/** The JSON payload of a push message, read by the service worker (`web/public/sw.js`). */
export const PushPayloadSchema = z.object({
  kind: NotifyKindSchema.or(z.literal('test')),
  title: z.string(),
  body: z.string(),
  tag: z.string(),
  /** In-app path opened on click. */
  url: z.string(),
});
export type PushPayload = z.infer<typeof PushPayloadSchema>;
