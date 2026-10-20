import type { InAppNotification, NotificationSpec, NotifyKind } from '@awm/shared';
import { NOTIFY_KINDS } from '@awm/shared';

/**
 * Desktop notifications: preferences and coalescing (no React, no DOM globals unless passed in). The kind rules and
 * `classify` live in `@awm/shared` (the server's Web Push uses them too). The hook in `hooks/useNotifications.ts`
 * wires this to the live WebSocket feed and the Notification API.
 */

export type { ClassifyOptions, NotificationSpec, NotifyKind } from '@awm/shared';
export { BROWSER_NOTIFY_KINDS, classify, NOTIFY_KIND_LABELS, NOTIFY_KINDS, NOTIFY_RULES } from '@awm/shared';

export const NOTIFY_PREFS_KEY = 'awm.notifications.v1';

export interface NotificationPrefs {
  enabled: boolean;
  /** Only notify while this tab is hidden or unfocused. */
  onlyWhenHidden: boolean;
  sound: boolean;
  /** Also notify through Web Push while no AWM tab is open (CONTRACT "Web Push"). */
  push: boolean;
  kinds: Record<NotifyKind, boolean>;
}

export const DEFAULT_PREFS: NotificationPrefs = {
  enabled: false,
  onlyWhenHidden: true,
  sound: false,
  push: false,
  kinds: {
    needsInput: true,
    blocked: true,
    done: true,
    inReview: true,
    agentRegistered: true,
    orphaned: false,
    agentStale: false,
    // Router-only (signed-in users); `classify` never produces it, so the browser path keeps it off.
    statusChanged: false,
    mentioned: false,
    // Router-only too: the server's due scanner writes it, `classify` never produces it.
    due: false,
    // Router-only pseudo-kind (the digest mail opt-in); no rule, so the browser path never notifies it.
    projectDigest: false,
  },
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
    push: bool(d.push, DEFAULT_PREFS.push),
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

/**
 * Whether a router notification (signed-in user) is shown as a desktop toast. The server already applied the user's
 * kind and project settings, so the local per-kind switches are ignored; `enabled` and `onlyWhenHidden` still apply.
 */
export function shouldShowRouted(
  prefs: NotificationPrefs,
  env: { support: NotifySupport; background: boolean },
): boolean {
  return prefs.enabled && env.support === 'granted' && (!prefs.onlyWhenHidden || env.background);
}

/** Browser tag of a feed row: the one Web Push uses (`awm-<activity id>`), so a toast and a push dedupe. */
export const notificationTag = (n: Pick<InAppNotification, 'id' | 'activityId'>): string =>
  `awm-${n.activityId ?? n.id}`;

/** The desktop notification of a feed row (merged with others of the same kind and task by the coalescer). */
export function specFromNotification(n: InAppNotification): NotificationSpec {
  const item = n.body.split('\n')[0] || n.title;
  return {
    kind: n.kind,
    title: n.title,
    body: n.body,
    tag: notificationTag(n),
    url: n.url,
    groupKey: `${n.kind}|${n.taskId ?? n.projectId}`,
    item,
    plural: (count) => `${count} notifications: ${n.title}`,
  };
}

/** Unread rows that were not shown yet, oldest first; every row's id is added to `seen`. */
export function takeNewNotifications(rows: readonly InAppNotification[], seen: Set<string>): InAppNotification[] {
  const fresh = rows.filter((r) => r.readAt === null && !seen.has(r.id));
  for (const r of rows) seen.add(r.id);
  return fresh.reverse();
}
