import type { ActivityHint, ServerEvent, Status } from '@awm/shared';
import { projectHref, taskPath } from '@/lib/nav/hrefs';

/**
 * Desktop notifications: pure rules, preferences and coalescing (no React, no DOM globals unless passed in).
 * The hook in `hooks/useNotifications.ts` wires this to the SSE stream and the Notification API.
 */

export const NOTIFY_PREFS_KEY = 'awm.notifications.v1';

export const NOTIFY_KINDS = ['needsInput', 'blocked', 'done', 'inReview', 'agentRegistered', 'orphaned', 'agentStale'] as const;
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

export interface NotificationPrefs {
  enabled: boolean;
  /** Only notify while this tab is hidden or unfocused. */
  onlyWhenHidden: boolean;
  sound: boolean;
  kinds: Record<NotifyKind, boolean>;
}

export const DEFAULT_PREFS: NotificationPrefs = {
  enabled: false,
  onlyWhenHidden: true,
  sound: false,
  kinds: { needsInput: true, blocked: true, done: true, inReview: true, agentRegistered: true, orphaned: false, agentStale: false },
};

export type PrefsStorage = Pick<Storage, 'getItem' | 'setItem'>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);

/** Parses stored prefs: invalid JSON -> defaults, unknown keys dropped, missing / mistyped keys defaulted. */
export function parsePrefs(raw: string | null | undefined): NotificationPrefs {
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : undefined;
  } catch {
    data = undefined;
  }
  const d = isRecord(data) ? data : {};
  const k = isRecord(d.kinds) ? d.kinds : {};
  const kinds = {} as Record<NotifyKind, boolean>;
  for (const kind of NOTIFY_KINDS) kinds[kind] = bool(k[kind], DEFAULT_PREFS.kinds[kind]);
  return {
    enabled: bool(d.enabled, DEFAULT_PREFS.enabled),
    onlyWhenHidden: bool(d.onlyWhenHidden, DEFAULT_PREFS.onlyWhenHidden),
    sound: bool(d.sound, DEFAULT_PREFS.sound),
    kinds,
  };
}

/** Reads prefs; any storage failure (blocked, private mode) gives the defaults. */
export function loadPrefs(storage?: PrefsStorage): NotificationPrefs {
  try {
    return parsePrefs((storage ?? localStorage).getItem(NOTIFY_PREFS_KEY));
  } catch {
    return parsePrefs(null);
  }
}

/** Stores prefs; returns false when storage failed. */
export function savePrefs(prefs: NotificationPrefs, storage?: PrefsStorage): boolean {
  try {
    (storage ?? localStorage).setItem(NOTIFY_PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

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
  /** Project name to show in the body (from the cached projects list; omitted if unknown). */
  projectName?: string;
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
    url: ev.taskId ? taskPath(ev.projectId, ev.taskId) : projectHref(ev.projectId),
    groupKey: `${rule.kind}|${ev.taskId ?? ev.projectId}`,
    item: rule.item(h),
    plural: rule.plural,
  };
}

/** Max items listed in a merged body before "and N more". */
export const MERGED_ITEMS_MAX = 5;

/** Merges a burst of same-group specs into one notification (one spec is returned unchanged). */
export function mergeSpecs(specs: readonly NotificationSpec[]): NotificationSpec {
  const first = specs[0];
  if (!first) throw new Error('mergeSpecs needs at least one spec');
  if (specs.length === 1) return first;
  const shown = specs.slice(0, MERGED_ITEMS_MAX).map((s) => s.item);
  const more = specs.length - shown.length;
  return {
    ...first,
    title: first.plural(specs.length),
    body: more > 0 ? `${shown.join('\n')}\n…and ${more} more` : shown.join('\n'),
  };
}

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export const COALESCE_MS = 500;

/**
 * Collects specs per `groupKey` for `delayMs` after the first one, then calls `flush` once with the merged spec.
 * `dispose()` drops whatever is pending.
 */
export function createCoalescer(
  flush: (spec: NotificationSpec) => void,
  delayMs: number = COALESCE_MS,
  timers: Timers = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
  },
) {
  const groups = new Map<string, { specs: NotificationSpec[]; timer: unknown }>();
  return {
    push(spec: NotificationSpec) {
      const group = groups.get(spec.groupKey);
      if (group) {
        group.specs.push(spec);
        return;
      }
      const timer = timers.setTimeout(() => {
        const g = groups.get(spec.groupKey);
        groups.delete(spec.groupKey);
        if (g) flush(mergeSpecs(g.specs));
      }, delayMs);
      groups.set(spec.groupKey, { specs: [spec], timer });
    },
    dispose() {
      for (const g of groups.values()) timers.clearTimeout(g.timer);
      groups.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/** `unsupported` = no Notification API; `insecure` = not localhost / HTTPS; else the permission. */
export type NotifySupport = 'unsupported' | 'insecure' | NotificationPermission;

export function notifySupport(env: {
  hasNotification: boolean;
  isSecureContext: boolean;
  permission?: NotificationPermission;
}): NotifySupport {
  if (!env.isSecureContext) return 'insecure';
  if (!env.hasNotification) return 'unsupported';
  return env.permission ?? 'default';
}

/** Whether a classified notification is shown now. */
export function shouldShow(
  prefs: NotificationPrefs,
  kind: NotifyKind,
  env: { support: NotifySupport; background: boolean },
): boolean {
  return prefs.enabled && env.support === 'granted' && prefs.kinds[kind] && (!prefs.onlyWhenHidden || env.background);
}
