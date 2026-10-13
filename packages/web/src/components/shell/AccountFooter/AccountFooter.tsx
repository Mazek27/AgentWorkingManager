import { Link } from 'react-router';
import type { AuthMe } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { ROLE_LABELS } from '@/lib/agents/users';

/**
 * Sidebar footer line of the signed-in user (CONTRACT "Users"): the name, the role and Sign out. Nothing for an
 * anonymous session (no login, or a board without named users).
 */
export function AccountFooter({ me, onSignOut, signingOut = false }: { me: AuthMe | undefined; onSignOut: () => void; signingOut?: boolean }) {
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="flex items-center justify-between gap-2 px-2.5 text-xs">
      <span className="min-w-0 truncate text-muted">
        Signed in as <span className="font-semibold text-fg">{user.name}</span> · {ROLE_LABELS[user.role]}
      </span>
      <span className="flex shrink-0 items-center gap-2">
        <Link to="/settings/notifications" className="text-xs underline">
          Notifications
        </Link>
        <Button variant="link" className="text-xs" disabled={signingOut} onClick={onSignOut}>
          Sign out
        </Button>
      </span>
    </div>
  );
}
