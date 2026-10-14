import { Link } from 'react-router';
import type { AuthMe } from '@awm/shared';
import { Button } from '@/components/ui/Button';
import { ROLE_LABELS } from '@/lib/agents/users';

/**
 * Sidebar footer caption of the signed-in user (CONTRACT "Users"), 12px on two lines: "Signed in as <name> · <role>"
 * over "Notifications · Sign out" (accent-text links). Nothing for an anonymous session (no login, or a board without
 * named users). The live-updates row with the icon buttons sits below it in the Sidebar.
 */
export function AccountFooter({ me, onSignOut, signingOut = false }: { me: AuthMe | undefined; onSignOut: () => void; signingOut?: boolean }) {
  const user = me?.user;
  if (!user) return null;
  return (
    <div className="px-2.5 text-xs text-muted">
      <p className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
        <span className="shrink-0">Signed in as</span>
        <b className="min-w-0 truncate font-semibold text-fg">
          {user.name}
        </b>
        <span className="shrink-0">· {ROLE_LABELS[user.role]}</span>
      </p>
      <p className="flex items-center gap-1">
        <Link to="/settings/notifications" className="text-accent-text hover:underline">
          Notifications
        </Link>
        <span aria-hidden="true">·</span>
        <Button variant="link" className="text-xs" disabled={signingOut} onClick={onSignOut}>
          Sign out
        </Button>
      </p>
    </div>
  );
}
