import type { NotificationChannel, NotificationScope, NotificationSettings } from '@awm/shared';
import { kindAllowsChannel, NOTIFY_KIND_META } from '@awm/shared';
import { Checkbox } from '@/components/ui/Checkbox';
import { Select } from '@/components/ui/Select';
import { Toggle } from '@/components/ui/Toggle';
import { Tip } from '@/components/ui/Tooltip';
import {
  CHANNEL_LABELS,
  EMAIL_ONLY_KINDS,
  GRID_CHANNELS,
  GRID_KINDS,
  rowValue,
  SCOPE_LABELS,
  setChannel,
  setInherit,
  setScope,
} from '@/lib/notifications/grid';
import { cn } from '@/lib/utils';

export interface ChannelAvailability {
  channel: NotificationChannel;
  /** False = the checkboxes of the column are disabled and `reason` says why. */
  available: boolean;
  /** Tooltip of the column (why it is unavailable, or a hint). */
  reason?: string;
}

export interface NotificationGridProps {
  /** `global`: the user's settings; `override`: one project's override (a row is "Inherit" until edited). */
  mode: 'global' | 'override';
  value: NotificationSettings;
  /** Built-in defaults (`MyNotificationSettings.defaults`). */
  defaults: NotificationSettings;
  /** Override mode: the global settings an inherited row shows. */
  global?: NotificationSettings;
  onChange: (next: NotificationSettings) => void;
  channels: readonly ChannelAvailability[];
  pending?: boolean;
}

const SCOPE_OPTIONS = (Object.keys(SCOPE_LABELS) as NotificationScope[]).map((value) => ({
  value,
  label: SCOPE_LABELS[value],
}));

// Static class strings (Tailwind): kind | channel columns (90px) | tasks scope | inherit (override only). Three channels, four with email.
const COLS_3 = 'sm:grid-cols-[minmax(0,1fr)_repeat(3,5.625rem)_8.5rem]';
const COLS_4 = 'sm:grid-cols-[minmax(0,1fr)_repeat(4,5.625rem)_8.5rem]';
const COLS_3_OVERRIDE = 'sm:grid-cols-[minmax(0,1fr)_repeat(3,5.625rem)_8.5rem_4.5rem]';
const COLS_4_OVERRIDE = 'sm:grid-cols-[minmax(0,1fr)_repeat(4,5.625rem)_8.5rem_4.5rem]';

/**
 * Notification kinds x channels (CONTRACT "Watchers and notifications"): per kind a Watched / All tasks select (task-scoped
 * kinds) and one checkbox per channel. Rows are a table from `sm` up and stacked cards below (no horizontal scroll).
 */
export function NotificationGrid({
  mode,
  value,
  defaults,
  global,
  onChange,
  channels,
  pending = false,
}: NotificationGridProps) {
  const override = mode === 'override';
  const availability = (channel: NotificationChannel) => channels.find((c) => c.channel === channel);
  // The email column (and the email-only digest row) exist only when the caller lists `email` (server has SMTP on).
  const withEmail = channels.some((c) => c.channel === 'email');
  const shownChannels: readonly NotificationChannel[] = withEmail ? [...GRID_CHANNELS, 'email'] : GRID_CHANNELS;
  const shownKinds = withEmail ? [...GRID_KINDS, ...EMAIL_ONLY_KINDS] : GRID_KINDS;
  const COLS = override ? (withEmail ? COLS_4_OVERRIDE : COLS_3_OVERRIDE) : withEmail ? COLS_4 : COLS_3;
  return (
    <div
      role="group"
      aria-label={override ? 'Project notification override' : 'Notification settings'}
      className="flex flex-col"
    >
      <div
        className={cn(
          'hidden items-center gap-x-2 border-b border-line pb-2 text-xs font-semibold text-muted sm:grid',
          COLS,
        )}
        aria-hidden="true"
      >
        <span />
        {shownChannels.map((channel) => (
          <Tip key={channel} content={availability(channel)?.reason}>
            <span>{CHANNEL_LABELS[channel]}</span>
          </Tip>
        ))}
        <span>Tasks</span>
        {override && <span>Inherit</span>}
      </div>
      {shownKinds.map((kind) => {
        const meta = NOTIFY_KIND_META[kind];
        const own = value.kinds[kind];
        const inherited = override && !own;
        const fallback = override ? (global?.kinds[kind] ?? defaults.kinds[kind]) : defaults.kinds[kind];
        const row = rowValue(kind, own, fallback);
        return (
          <div
            key={kind}
            data-kind={kind}
            data-inherited={inherited ? 'true' : undefined}
            className={cn(
              'grid grid-cols-1 items-center gap-x-2 gap-y-2 border-b border-line py-[9px] last:border-b-0',
              COLS,
            )}
          >
            <span className="text-sm font-medium">{meta.label}</span>
            {shownChannels.map((channel) => {
              if (!kindAllowsChannel(kind, channel)) return <span key={channel} className="hidden sm:block" />;
              const a = availability(channel);
              return (
                <div key={channel} className={cn('flex items-center gap-2 text-sm', inherited && 'opacity-60')}>
                  <Tip content={a?.available === false ? a.reason : undefined} wrap>
                    <Checkbox
                      checked={row.channels.includes(channel)}
                      disabled={pending || inherited || a?.available === false}
                      aria-label={`${meta.label} via ${CHANNEL_LABELS[channel]}`}
                      onCheckedChange={(on) => onChange(setChannel(value, kind, row, channel, on === true))}
                    />
                  </Tip>
                  <span aria-hidden="true" className="sm:hidden">
                    {CHANNEL_LABELS[channel]}
                  </span>
                </div>
              );
            })}
            <div className={cn(inherited && 'opacity-60')}>
              {meta.taskScoped && row.scope ? (
                <Select
                  value={row.scope}
                  onValueChange={(scope: NotificationScope) => onChange(setScope(value, kind, row, scope))}
                  options={SCOPE_OPTIONS}
                  size="sm"
                  disabled={pending || inherited}
                  aria-label={`${meta.label}: which tasks`}
                />
              ) : (
                <span className="text-xs text-muted">Whole project</span>
              )}
            </div>
            {override && (
              <Toggle
                variant="chip"
                pressed={inherited}
                disabled={pending}
                aria-label={`${meta.label}: inherit from your global settings`}
                onPressedChange={(inherit) => onChange(setInherit(value, kind, row, inherit))}
                className="justify-self-start"
              >
                Inherit
              </Toggle>
            )}
          </div>
        );
      })}
    </div>
  );
}
