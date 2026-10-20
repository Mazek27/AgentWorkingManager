import type {
  NotificationChannel,
  NotificationKindSetting,
  NotificationScope,
  NotificationSettings,
  NotifyKind,
} from '@awm/shared';
import { kindAllowsChannel, NOTIFICATION_CHANNELS, NOTIFY_KIND_META, NOTIFY_KINDS } from '@awm/shared';

/** What a grid row shows: the channels and, for task-scoped kinds, the scope. */
export interface RowValue {
  channels: NotificationChannel[];
  scope: NotificationScope | null;
}

export const CHANNEL_LABELS: Record<NotificationChannel, string> = {
  inApp: 'In-app',
  push: 'Push',
  webhook: 'Webhook',
  email: 'Email',
};

/**
 * Channels and kinds the grid always shows. The `email` column and the `projectDigest` row (email only) are added by the
 * grid when its `channels` prop lists `email` (the server has SMTP on, CONTRACT "Email").
 */
export const GRID_CHANNELS: readonly NotificationChannel[] = NOTIFICATION_CHANNELS.filter((c) => c !== 'email');
export const GRID_KINDS: readonly NotifyKind[] = NOTIFY_KINDS.filter((k) => k !== 'projectDigest');
/** Kinds only the email channel serves (`projectDigest`). */
export const EMAIL_ONLY_KINDS: readonly NotifyKind[] = NOTIFY_KINDS.filter((k) => !kindAllowsChannel(k, 'inApp'));

export const SCOPE_LABELS: Record<NotificationScope, string> = { watched: 'Watched tasks', all: 'All tasks' };

/** One kind's entry as the grid shows it: `entry`, else `fallback` (the global entry or the defaults), else the kind's built-in default. */
export function rowValue(
  kind: NotifyKind,
  entry?: NotificationKindSetting,
  fallback?: NotificationKindSetting,
): RowValue {
  const meta = NOTIFY_KIND_META[kind];
  const src = entry ?? fallback;
  return {
    channels: src ? [...src.channels] : [...meta.defaultChannels],
    scope: meta.taskScoped ? (src?.scope ?? meta.defaultScope) : null,
  };
}

function withEntry(settings: NotificationSettings, kind: NotifyKind, row: RowValue): NotificationSettings {
  const entry: NotificationKindSetting = { channels: row.channels, ...(row.scope ? { scope: row.scope } : {}) };
  return { ...settings, kinds: { ...settings.kinds, [kind]: entry } };
}

/** Turns one channel of a kind on or off; `current` is the row as shown (so an inherited row becomes explicit). */
export function setChannel(
  settings: NotificationSettings,
  kind: NotifyKind,
  current: RowValue,
  channel: NotificationChannel,
  on: boolean,
): NotificationSettings {
  const channels = current.channels.filter((c) => c !== channel);
  if (on) channels.push(channel);
  return withEntry(settings, kind, { ...current, channels });
}

/** Sets the scope (Watched / All tasks) of a task-scoped kind. */
export function setScope(
  settings: NotificationSettings,
  kind: NotifyKind,
  current: RowValue,
  scope: NotificationScope,
): NotificationSettings {
  return withEntry(settings, kind, { ...current, scope });
}

/** Override mode: `inherit` drops the kind's entry (the global one applies); otherwise it is copied from `current` to edit. */
export function setInherit(
  settings: NotificationSettings,
  kind: NotifyKind,
  current: RowValue,
  inherit: boolean,
): NotificationSettings {
  if (!inherit) return withEntry(settings, kind, current);
  const kinds = { ...settings.kinds };
  delete kinds[kind];
  return { ...settings, kinds };
}

/** Whether two settings documents say the same (key order independent, channels as sets). */
export function sameSettings(a: NotificationSettings, b: NotificationSettings): boolean {
  const norm = (s: NotificationSettings) =>
    Object.entries(s.kinds)
      .map(([k, v]) => [k, [...v.channels].sort().join(','), v.scope ?? ''].join('|'))
      .sort()
      .join(';');
  return norm(a) === norm(b);
}
