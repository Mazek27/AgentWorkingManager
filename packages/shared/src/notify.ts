import { z } from 'zod';
import type { Activity, ActivityHint, ServerEvent, Status } from './index.js';

/**
 * Notification rules shared by the browser (desktop notifications from the live feed, `web/lib/inbox/notify.ts`), the
 * server's legacy Web Push path (CONTRACT "Web Push") and the server's notification router (CONTRACT "Watchers and
 * notifications"): which activity rows notify, under which kind, with which text.
 */

export const NOTIFY_KINDS = [
  'needsInput',
  'blocked',
  'done',
  'inReview',
  'agentRegistered',
  'orphaned',
  'agentStale',
  'statusChanged',
  'mentioned',
  'due',
  // Pseudo-kind (router only, no NOTIFY_RULES entry): the per-user opt-in for the project digest mail.
  'projectDigest',
] as const;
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
  statusChanged: 'Task moved to To do or In progress',
  mentioned: 'Mentioned in a comment',
  due: 'Task due soon or overdue',
  projectDigest: 'Project digest (email)',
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
  /** Only the server's notification router uses the rule; `classify` (browser + legacy push path) skips it. */
  routerOnly?: boolean;
}

const taskLine = (h: ActivityHint) =>
  h.subtaskTitle ? `${h.title ?? 'Task'} / ${h.subtaskTitle}` : (h.title ?? 'Task');

const STATUS_WORDS: Partial<Record<Status, string>> = { todo: 'To do', in_progress: 'In progress' };

/** One row per notified (activity type, status); first match wins. */
export const NOTIFY_RULES: readonly Rule[] = [
  {
    type: 'question.asked',
    kind: 'needsInput',
    title: 'Needs input',
    plural: (n) => `${n} questions need input`,
    item: (h) => h.question ?? taskLine(h),
    // Answered provisionally (owner away): nobody has to answer it now.
    when: (h) => !h.provisional,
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
  {
    type: 'task.status_changed',
    kind: 'statusChanged',
    title: 'Status changed',
    plural: (n) => `${n} tasks changed status`,
    item: taskLine,
    when: (h) => h.status === 'todo' || h.status === 'in_progress',
    routerOnly: true,
  },
  {
    type: 'comment.mentioned',
    kind: 'mentioned',
    title: 'Mentioned',
    plural: (n) => `${n} mentions`,
    item: (h) => h.comment ?? taskLine(h),
    routerOnly: true,
  },
  {
    type: 'task.due_soon',
    kind: 'due',
    title: 'Task due soon',
    plural: (n) => `${n} tasks due soon`,
    item: taskLine,
    routerOnly: true,
  },
  {
    type: 'task.overdue',
    kind: 'due',
    title: 'Task overdue',
    plural: (n) => `${n} tasks overdue`,
    item: taskLine,
    routerOnly: true,
  },
];

/**
 * Kinds the browser path can produce (`classify`, the bell dialog, legacy push `kinds`): router-only kinds left out,
 * and so are kinds without a rule (`projectDigest`).
 */
export const BROWSER_NOTIFY_KINDS: readonly NotifyKind[] = NOTIFY_KINDS.filter((k) =>
  NOTIFY_RULES.some((r) => r.kind === k && !r.routerOnly),
);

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

/** First rule matching `h`; router-only rules only when `withRouterOnly`. */
const findRule = (h: ActivityHint, withRouterOnly: boolean) =>
  NOTIFY_RULES.find(
    (r) =>
      (withRouterOnly || !r.routerOnly) &&
      r.type === h.type &&
      (r.status === undefined || r.status === h.status) &&
      (!r.when || r.when(h)),
  );

/**
 * The text of the notification for `h` under `rule`, shared by `classify` and `notificationFromActivity`.
 * `h.agentName` is the actor (an agent, or a user's name on the router path); null = no actor line.
 */
function specFor(
  rule: Rule,
  h: ActivityHint,
  projectId: string,
  taskId: string | undefined,
  projectName?: string,
  dueText?: string,
): NotificationSpec {
  const actor = h.agentName;
  let main: string;
  let by: string;
  switch (h.type) {
    case 'question.asked':
      main = h.question ? `${taskLine(h)}: ${h.question}` : taskLine(h);
      by = actor ? `asked by ${actor}` : '';
      break;
    case 'comment.mentioned':
      main = `${actor ? `${actor}: ` : ''}${h.comment ?? ''}\n${taskLine(h)}`.trim();
      by = '';
      break;
    case 'agent.registered':
      main = `${actor ?? 'An agent'} joined`;
      by = '';
      break;
    case 'agent.stale':
      main = `${actor ?? 'An agent'} stopped responding`;
      by = '';
      break;
    case 'task.orphaned':
      main = taskLine(h);
      by = actor ? `${actor} went stale` : '';
      break;
    case 'task.due_soon':
    case 'task.overdue':
      main = `${taskLine(h)} \u2014 ${dueText ?? (h.type === 'task.overdue' ? 'overdue' : 'due soon')}`;
      by = '';
      break;
    default:
      main = rule.routerOnly && h.status ? `${taskLine(h)} -> ${STATUS_WORDS[h.status] ?? h.status}` : taskLine(h);
      by = actor ? `by ${actor}` : '';
  }
  const meta = [by, projectName].filter(Boolean).join(' · ');
  return {
    kind: rule.kind,
    title: rule.title,
    body: meta ? `${main}\n${meta}` : main,
    tag: `awm-${h.id}`,
    url: notifyPath(projectId, taskId),
    groupKey: `${rule.kind}|${taskId ?? projectId}`,
    item: rule.item(h),
    plural: rule.plural,
  };
}

/**
 * Whether `ev` deserves a notification on the browser path, and its text. UI-originated changes (`agentName` null)
 * never do, nor do router-only kinds (`statusChanged`).
 */
export function classify(ev: ServerEvent, opts: ClassifyOptions = {}): NotificationSpec | null {
  const h = ev.activity;
  if (ev.type !== 'activity.added' || !h || h.agentName === null) return null;
  const rule = findRule(h, false);
  if (!rule) return null;
  return specFor(rule, h, ev.projectId, ev.taskId, opts.projectName);
}

// ---------------------------------------------------------------------------
// Notification router: watchers, per-user settings, in-app feed (CONTRACT "Watchers and notifications")
// ---------------------------------------------------------------------------

/** Channels a routed notification can go out on. A new channel is appended here and registered as a server adapter. */
export const NOTIFICATION_CHANNELS = ['inApp', 'push', 'webhook', 'email'] as const;
export const NotificationChannelSchema = z.enum(NOTIFICATION_CHANNELS);
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** Which tasks a task-scoped kind notifies about: the user's watched tasks only, or every task. */
export const NOTIFICATION_SCOPES = ['watched', 'all'] as const;
export const NotificationScopeSchema = z.enum(NOTIFICATION_SCOPES);
export type NotificationScope = (typeof NOTIFICATION_SCOPES)[number];

export interface NotifyKindMeta {
  label: string;
  /** About a task (scope `watched` / `all` applies); false = project-level, always resolved as scope `all`. */
  taskScoped: boolean;
  defaultScope: NotificationScope;
  defaultChannels: readonly NotificationChannel[];
  /** The only channels the kind may use (settings with others are rejected / dropped); missing = every channel. */
  allowedChannels?: readonly NotificationChannel[];
  /** Only the event's `directUserIds` receive it (reason `direct`): never watchers, never scope `all`. */
  directOnly?: boolean;
}

/** Label and router defaults per kind (what a user without settings gets). */
export const NOTIFY_KIND_META: Record<NotifyKind, NotifyKindMeta> = {
  needsInput: {
    label: NOTIFY_KIND_LABELS.needsInput,
    taskScoped: true,
    defaultScope: 'all',
    defaultChannels: ['inApp', 'push'],
  },
  blocked: {
    label: NOTIFY_KIND_LABELS.blocked,
    taskScoped: true,
    defaultScope: 'watched',
    defaultChannels: ['inApp', 'push'],
  },
  done: { label: NOTIFY_KIND_LABELS.done, taskScoped: true, defaultScope: 'watched', defaultChannels: ['inApp'] },
  inReview: {
    label: NOTIFY_KIND_LABELS.inReview,
    taskScoped: true,
    defaultScope: 'all',
    defaultChannels: ['inApp', 'push'],
  },
  statusChanged: {
    label: NOTIFY_KIND_LABELS.statusChanged,
    taskScoped: true,
    defaultScope: 'watched',
    defaultChannels: ['inApp'],
  },
  due: { label: NOTIFY_KIND_LABELS.due, taskScoped: true, defaultScope: 'all', defaultChannels: ['inApp', 'push'] },
  orphaned: {
    label: NOTIFY_KIND_LABELS.orphaned,
    taskScoped: true,
    defaultScope: 'watched',
    defaultChannels: ['inApp'],
  },
  agentRegistered: {
    label: NOTIFY_KIND_LABELS.agentRegistered,
    taskScoped: false,
    defaultScope: 'all',
    defaultChannels: [],
  },
  agentStale: { label: NOTIFY_KIND_LABELS.agentStale, taskScoped: false, defaultScope: 'all', defaultChannels: [] },
  mentioned: {
    label: NOTIFY_KIND_LABELS.mentioned,
    taskScoped: false,
    defaultScope: 'all',
    defaultChannels: ['inApp', 'push'],
    directOnly: true,
  },
  // Not produced from activity rows: the digest resolves it (`kind: 'projectDigest'`) to find its email recipients.
  projectDigest: {
    label: NOTIFY_KIND_LABELS.projectDigest,
    taskScoped: false,
    defaultScope: 'all',
    defaultChannels: [],
    allowedChannels: ['email'],
  },
};

/** Whether `kind` may notify on `channel` (NotifyKindMeta.allowedChannels). */
export function kindAllowsChannel(kind: NotifyKind, channel: NotificationChannel): boolean {
  const allowed = NOTIFY_KIND_META[kind].allowedChannels;
  return !allowed || allowed.includes(channel);
}

const uniq = <T>(list: T[]): T[] => [...new Set(list)];

/** One kind's setting: the channels it notifies on and, for task-scoped kinds, which tasks (missing = the default). */
export const NotificationKindSettingSchema = z.object({
  channels: z
    .array(NotificationChannelSchema)
    .max(NOTIFICATION_CHANNELS.length * 2)
    .transform(uniq),
  scope: NotificationScopeSchema.optional(),
});
export type NotificationKindSetting = z.infer<typeof NotificationKindSettingSchema>;

/** A user's global settings (`PUT /api/me/notification-settings`); a missing kind = its default. A channel the kind does not allow is rejected. */
export const NotificationSettingsSchema = z.object({
  kinds: z.partialRecord(NotifyKindSchema, NotificationKindSettingSchema).superRefine((kinds, ctx) => {
    for (const [kind, setting] of Object.entries(kinds) as [NotifyKind, NotificationKindSetting | undefined][]) {
      for (const channel of setting?.channels ?? []) {
        if (kindAllowsChannel(kind, channel)) continue;
        ctx.addIssue({
          code: 'custom',
          path: [kind, 'channels'],
          message: `${kind} only allows ${(NOTIFY_KIND_META[kind].allowedChannels ?? []).join(', ')} (got ${channel})`,
        });
      }
    }
  }),
});
export type NotificationSettings = z.output<typeof NotificationSettingsSchema>;

/** A per-project override (`PUT /api/me/notification-settings/projects/:projectId`): a kind set here replaces the global entry. */
export const ProjectNotificationOverrideSchema = NotificationSettingsSchema.extend({
  /** Nothing from this project notifies the user. */
  muted: z.boolean().default(false),
});
export type ProjectNotificationOverride = z.output<typeof ProjectNotificationOverrideSchema>;
/** Request body as sent (`muted` optional). */
export type ProjectNotificationOverrideInput = z.input<typeof ProjectNotificationOverrideSchema>;

/** `GET /api/me/notification-settings`. `defaults` lists every kind (NOTIFY_KIND_META). */
export const MyNotificationSettingsSchema = z.object({
  global: NotificationSettingsSchema,
  projects: z.array(z.object({ projectId: z.string(), override: ProjectNotificationOverrideSchema })),
  defaults: NotificationSettingsSchema,
  /**
   * Ids of the projects (that the user currently sees) where they have at least one enabled personal webhook, i.e.
   * where the `webhook` channel can deliver. Optional: an older server omits it (the UI then treats the channel as available).
   */
  personalWebhookProjectIds: z.array(z.string()).optional(),
});
export type MyNotificationSettings = z.output<typeof MyNotificationSettingsSchema>;

/** The defaults of every kind as one NotificationSettings document (scope only on task-scoped kinds). */
export function defaultNotificationSettings(): NotificationSettings {
  const kinds: NotificationSettings['kinds'] = {};
  for (const kind of NOTIFY_KINDS) {
    const meta = NOTIFY_KIND_META[kind];
    kinds[kind] = { channels: [...meta.defaultChannels], ...(meta.taskScoped ? { scope: meta.defaultScope } : {}) };
  }
  return { kinds };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reads a stored settings document (`user_notification_settings.settings`: a JSON string or the parsed value)
 * leniently. Never throws: invalid JSON or shapes give empty settings; unknown kinds, unknown channels and a bad scope
 * are dropped (so a rollback to a server with fewer kinds or channels keeps reading), and so are channels the kind does
 * not allow. Works for global documents too
 * (`muted` is then false).
 */
export function parseStoredNotificationSettings(raw: unknown): ProjectNotificationOverride {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      data = undefined;
    }
  }
  const doc = isPlainObject(data) ? data : {};
  const kinds: NotificationSettings['kinds'] = {};
  if (isPlainObject(doc.kinds)) {
    for (const [key, value] of Object.entries(doc.kinds)) {
      const kind = NotifyKindSchema.safeParse(key);
      if (!kind.success || !isPlainObject(value) || !Array.isArray(value.channels)) continue;
      const channels = uniq(
        value.channels.filter(
          (c): c is NotificationChannel =>
            NotificationChannelSchema.safeParse(c).success && kindAllowsChannel(kind.data, c as NotificationChannel),
        ),
      );
      const scope = NotificationScopeSchema.safeParse(value.scope);
      kinds[kind.data] = { channels, ...(scope.success ? { scope: scope.data } : {}) };
    }
  }
  return { kinds, muted: doc.muted === true };
}

export interface EffectiveNotificationSetting {
  channels: NotificationChannel[];
  scope: NotificationScope;
  muted: boolean;
}

/**
 * The setting that applies to `kind` for one user in one project. Per kind, the override's entry replaces the global
 * entry, which replaces the default (NOTIFY_KIND_META); an entry without `scope` uses the default scope; project-level
 * kinds always resolve to scope `all`; channels the kind does not allow are dropped. `muted` comes from the override (false without one).
 */
export function effectiveNotificationSetting(
  kind: NotifyKind,
  global?: Pick<NotificationSettings, 'kinds'> | null,
  override?: (Pick<NotificationSettings, 'kinds'> & { muted?: boolean }) | null,
): EffectiveNotificationSetting {
  const meta = NOTIFY_KIND_META[kind];
  const entry = override?.kinds[kind] ?? global?.kinds[kind];
  const channels = (entry ? [...entry.channels] : [...meta.defaultChannels]).filter((c) => kindAllowsChannel(kind, c));
  const scope: NotificationScope = meta.taskScoped ? (entry?.scope ?? meta.defaultScope) : 'all';
  return { channels, scope, muted: override?.muted === true };
}

/** Why a user got a notification: addressed to them, a task they watch, or a kind they take for all tasks. */
export const NOTIFICATION_REASONS = ['direct', 'watching', 'subscribed'] as const;
export const NotificationReasonSchema = z.enum(NOTIFICATION_REASONS);
export type NotificationReason = (typeof NOTIFICATION_REASONS)[number];

/** One in-app notification (a row of the user's feed). */
export const NotificationSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  taskId: z.string().nullable(),
  subtaskId: z.string().nullable(),
  activityId: z.string().nullable(),
  kind: NotifyKindSchema,
  reason: NotificationReasonSchema,
  title: z.string(),
  body: z.string(),
  /** In-app path opened on click. */
  url: z.string(),
  actorName: z.string().nullable(),
  createdAt: z.string(),
  /** When the user marked it read; null = unread. */
  readAt: z.string().nullable(),
});
/** Named `InAppNotification` so it never shadows the DOM `Notification` in the web app. */
export type InAppNotification = z.infer<typeof NotificationSchema>;

/** `GET /api/me/notifications`: newest first; `nextBefore` = the id to pass as `before` for the next page, null = end. */
export const NotificationFeedSchema = z.object({
  notifications: z.array(NotificationSchema),
  unreadCount: z.number().int(),
  nextBefore: z.string().nullable(),
});
export type NotificationFeed = z.infer<typeof NotificationFeedSchema>;

/** `GET /api/me/notifications/unread-count`: the feed's `unreadCount` without the feed. */
export const UnreadCountSchema = z.object({ unreadCount: z.number().int() });
export type UnreadCount = z.infer<typeof UnreadCountSchema>;

/** Max page size of `GET /api/me/notifications`. */
export const NOTIFICATION_FEED_LIMIT_MAX = 100;

const blankAsAbsent = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** `GET /api/me/notifications?unread=1&limit=50&before=<id>&kind=mentioned`. */
export const NotificationFeedQuery = z.object({
  unread: z.preprocess(blankAsAbsent, z.stringbool().optional()),
  limit: z.preprocess(blankAsAbsent, z.coerce.number().int().min(1).max(NOTIFICATION_FEED_LIMIT_MAX).default(50)),
  before: z.preprocess(blankAsAbsent, z.string().min(1).optional()),
  /** Only notifications of this kind (`unreadCount` stays global). */
  kind: z.preprocess(blankAsAbsent, NotifyKindSchema.optional()),
});
export type NotificationFeedQuery = z.infer<typeof NotificationFeedQuery>;

/** Max ids per `POST /api/me/notifications/read`. */
export const MARK_NOTIFICATIONS_READ_MAX = 200;

/** `POST /api/me/notifications/read`: these ids, or every unread notification. */
export const MarkNotificationsReadInput = z.union([
  z.object({ ids: z.array(z.string().min(1)).min(1).max(MARK_NOTIFICATIONS_READ_MAX) }),
  z.object({ all: z.literal(true) }),
]);
export type MarkNotificationsReadInput = z.infer<typeof MarkNotificationsReadInput>;

/** How a user came to watch a task: the Watch button, created it, answered a question on it, was asked a question on it. */
export const WATCH_SOURCES = ['manual', 'creator', 'answer', 'asked'] as const;
export const WatchSourceSchema = z.enum(WATCH_SOURCES);
export type WatchSource = (typeof WATCH_SOURCES)[number];

export const TaskWatcherSchema = z.object({
  userId: z.string(),
  userName: z.string(),
  source: WatchSourceSchema,
  createdAt: z.string(),
});
export type TaskWatcher = z.infer<typeof TaskWatcherSchema>;

/** `GET /api/tasks/:id/watchers`, `PUT|DELETE /api/tasks/:id/watch`. `watching`: the signed-in user is one of them. */
export const TaskWatchersSchema = z.object({
  watchers: z.array(TaskWatcherSchema),
  count: z.number().int(),
  watching: z.boolean(),
});
export type TaskWatchers = z.infer<typeof TaskWatchersSchema>;

/** A notification derived from an activity row, before the router picks its recipients. */
export interface NotificationDraft {
  kind: NotifyKind;
  title: string;
  body: string;
  /** `awm-<activityId>`: the browser path's tag, so a routed push and a desktop notification dedupe. */
  tag: string;
  /** In-app path opened on click. */
  url: string;
  /** New status (`*.status_changed` rows). */
  status?: Status;
  /** Users who always get it (`question.asked` addressed to a user: `payload.toUserId`). */
  directUserIds?: string[];
}

/** What `notificationFromActivity` cannot read from the row itself. */
export interface NotificationLookup {
  taskTitle?: string;
  subtaskTitle?: string;
  projectName?: string;
  /** `agent.registered`: whether this registration created the agent. */
  isNew?: boolean;
}

const STATUS_VALUES: readonly string[] = ['todo', 'in_progress', 'in_review', 'done', 'blocked'] satisfies Status[];
const asStatus = (v: unknown): Status | undefined =>
  typeof v === 'string' && STATUS_VALUES.includes(v) ? (v as Status) : undefined;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `due today` / `due tomorrow` / `due in N days`, or `N day(s) overdue (due YYYY-MM-DD)`, from a due activity payload. */
function dueText(type: string, payload: Record<string, unknown>): string | undefined {
  if (type === 'task.due_soon') {
    const left = typeof payload.daysLeft === 'number' ? payload.daysLeft : undefined;
    if (left === undefined) return typeof payload.dueDate === 'string' ? `due ${payload.dueDate}` : undefined;
    return left <= 0 ? 'due today' : left === 1 ? 'due tomorrow' : `due in ${left} days`;
  }
  if (type === 'task.overdue') {
    const over = typeof payload.daysOverdue === 'number' ? payload.daysOverdue : undefined;
    const date = typeof payload.dueDate === 'string' ? ` (due ${payload.dueDate})` : '';
    return over === undefined ? `overdue${date}` : `${plural(over, 'day')} overdue${date}`;
  }
  return undefined;
}

/**
 * The router's notification for an activity row, or null when the row does not notify. Same rules and text as
 * `classify` plus the router-only kinds; unlike `classify`, UI changes notify too (the actor line names the agent,
 * else the user, else nobody). Pure: titles and the project name come from `lookup`.
 */
export function notificationFromActivity(
  row: Pick<Activity, 'id' | 'type' | 'projectId' | 'taskId' | 'subtaskId' | 'agentName' | 'userName' | 'payload'>,
  lookup: NotificationLookup = {},
): NotificationDraft | null {
  const h: ActivityHint = { id: row.id, type: row.type, agentName: row.agentName ?? row.userName ?? null };
  const from = asStatus(row.payload.from);
  const to = asStatus(row.payload.to);
  if (from) h.from = from;
  if (to) h.status = to;
  if (lookup.taskTitle !== undefined) h.title = lookup.taskTitle;
  if (lookup.subtaskTitle !== undefined) h.subtaskTitle = lookup.subtaskTitle;
  if (row.type === 'question.asked' && typeof row.payload.question === 'string') h.question = row.payload.question;
  if (row.type === 'question.asked' && row.payload.provisional === true) h.provisional = true;
  if (row.type === 'comment.mentioned' && typeof row.payload.excerpt === 'string') h.comment = row.payload.excerpt;
  if (row.type === 'agent.registered' && lookup.isNew !== undefined) h.isNew = lookup.isNew;
  const rule = findRule(h, true);
  if (!rule) return null;
  const spec = specFor(
    rule,
    h,
    row.projectId,
    row.taskId ?? undefined,
    lookup.projectName,
    dueText(row.type, row.payload),
  );
  const draft: NotificationDraft = {
    kind: spec.kind,
    title: spec.title,
    body: spec.body,
    tag: spec.tag,
    url: spec.url,
  };
  if (to) draft.status = to;
  const toUserId = row.payload.toUserId;
  if (row.type === 'question.asked' && typeof toUserId === 'string' && toUserId) draft.directUserIds = [toUserId];
  if (row.type === 'comment.mentioned') {
    const mentions = Array.isArray(row.payload.mentions) ? row.payload.mentions : [];
    const ids = mentions.flatMap((m: unknown) => {
      const r = m as { kind?: unknown; id?: unknown } | null;
      return r && r.kind === 'user' && typeof r.id === 'string' && r.id ? [r.id] : [];
    });
    if (ids.length) draft.directUserIds = [...new Set(ids)];
    if (typeof row.payload.commentId === 'string') draft.url = `${draft.url}#comment-${row.payload.commentId}`;
  }
  return draft;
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

const PushEndpoint = z.url({ protocol: /^https$/ }).max(PUSH_ENDPOINT_MAX);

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

/**
 * The JSON payload of a push message, read by the service worker (`web/public/sw.js`). `device` = a new device request
 * for the admins (CONTRACT "Devices and forward-auth").
 */
export const PushPayloadSchema = z.object({
  kind: NotifyKindSchema.or(z.literal('test')).or(z.literal('device')),
  title: z.string(),
  body: z.string(),
  tag: z.string(),
  /** In-app path opened on click. */
  url: z.string(),
});
export type PushPayload = z.infer<typeof PushPayloadSchema>;
