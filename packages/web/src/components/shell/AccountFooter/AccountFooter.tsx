import type { AuthMe } from '@awm/shared';
import { Link } from 'react-router';
import { Button } from '@/components/ui/Button';
import { agentInitials } from '@/lib/agents/agents';
import { ROLE_LABELS } from '@/lib/agents/users';

/**
 * Sidebar footer of the signed-in user (CONTRACT "Users"), 12px: a 22px round initials avatar beside the name over
 * "<Role> · Notifications · Sign out" (accent-text links). Nothing for an anonymous session (no login, or a board
 * without named users). The live-updates row with the icon buttons sits below it in the Sidebar.
 */
export function AccountFooter({
  me,
  onSignOut,
  signingOut = false,
}: {
  me: AuthMe | undefined;
  onSignOut: () => void;
  signingOut?: boolean;
}) {
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="flex items-center gap-2 px-2.5 text-xs text-muted">
      <span
        aria-hidden="true"
        className="inline-flex size-[22px] shrink-0 select-none items-center justify-center rounded-full bg-line text-[10px] font-semibold leading-none text-muted"
      >
        {agentInitials(user.name)}
      </span>
      <div className="min-w-0">
        <p className="truncate font-semibold text-fg">{user.name}</p>
        <p className="flex items-center gap-1 whitespace-nowrap">
          <span className="shrink-0">{ROLE_LABELS[user.role]}</span>
          <span aria-hidden="true">·</span>
          <Link to="/settings/notifications" className="text-accent-text hover:underline">
            Notifications
          </Link>
          <span aria-hidden="true">·</span>
          <Button variant="link" className="text-xs" disabled={signingOut} onClick={onSignOut}>
            Sign out
          </Button>
        </p>
      </div>
    </div>
  );
}
