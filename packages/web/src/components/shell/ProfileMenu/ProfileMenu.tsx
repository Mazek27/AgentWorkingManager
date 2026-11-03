import type { AuthMe } from '@awm/shared';
import { Link } from 'react-router';
import { useDevices, useNotificationSettings } from '@/api/queries';
import { SetupProgressBar } from '@/components/common/ProgressTracker';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { agentInitials } from '@/lib/agents/agents';
import { ROLE_LABELS } from '@/lib/agents/users';
import { nextSetupStep, profileSetupSteps, setupDoneCount, setupValueText } from '@/lib/setup/setup';

/**
 * Account menu in the sidebar footer: the trigger shows the initials avatar, name and role; the `role="menu"` panel
 * holds the account card (name, e-mail), a setup bar ("2 of 3 done", next step + Continue), Notifications, Devices
 * (admins) and Sign out. The device step only counts for viewers who can list devices.
 */
export function ProfileMenu({
  me,
  onSignOut,
  signingOut = false,
}: {
  me: AuthMe;
  onSignOut: () => void;
  signingOut?: boolean;
}) {
  const user = me.user;
  const settings = useNotificationSettings();
  const devices = useDevices(me.canManageUsers);
  if (!user) return null;
  const steps = profileSetupSteps({
    me,
    notificationSettings: settings.data,
    deviceCount: me.canManageUsers
      ? devices.data?.devices.filter((d) => d.status === 'approved' && (!d.user || d.user.id === user.id)).length
      : undefined,
  });
  const done = setupDoneCount(steps);
  const next = nextSetupStep(steps);
  const initials = (
    <span
      aria-hidden="true"
      className="inline-flex size-[22px] shrink-0 select-none items-center justify-center rounded-full bg-line text-[10px] font-semibold leading-none text-muted"
    >
      {agentInitials(user.name)}
    </span>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Account menu for ${user.name}`}
        className="flex w-full min-w-0 items-center gap-2 rounded-seg px-2.5 py-1 text-left text-xs text-muted outline-none hover:bg-bg focus-visible:outline-2 focus-visible:outline-accent"
      >
        {initials}
        <span className="min-w-0">
          <span className="block truncate font-semibold text-fg">{user.name}</span>
          <span className="block whitespace-nowrap">
            {ROLE_LABELS[user.role]}
            {next ? ` · setup ${done}/${steps.length}` : ''}
          </span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-[260px]">
        <div className="flex items-center gap-2.5 px-2 py-2">
          <span
            aria-hidden="true"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-line text-xs font-semibold text-muted"
          >
            {agentInitials(user.name)}
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-fg">{user.name}</p>
            <p className="truncate text-xs text-muted">{user.email ?? 'No e-mail set'}</p>
          </div>
        </div>
        {next && (
          <div className="flex flex-col gap-1.5 px-2 pb-2">
            <div className="flex items-center justify-between text-xs text-muted">
              <span>Account setup</span>
              <span className="font-mono">{setupValueText(done, steps.length)}</span>
            </div>
            <SetupProgressBar done={done} total={steps.length} label="Account setup" />
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate text-muted">Next: {next.label}</span>
              <Link to={next.href} className="shrink-0 font-semibold text-accent-text hover:underline">
                Continue
              </Link>
            </div>
          </div>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/settings/notifications">Notification settings</Link>
        </DropdownMenuItem>
        {me.canManageUsers && (
          <DropdownMenuItem asChild>
            <Link to="/devices">Devices</Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={signingOut} onSelect={onSignOut}>
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
