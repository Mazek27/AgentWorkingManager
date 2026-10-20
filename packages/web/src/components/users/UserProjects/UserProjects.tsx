import type { User, UserMembership } from '@awm/shared';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/Badge';

/** Chips shown before the "+N" overflow chip. */
const VISIBLE = 3;

/**
 * The projects a user can see on the Users page (CONTRACT "Users"): admins see every project, everyone else the open
 * projects plus the restricted ones they are members of. Each chip links to that project's Settings → Access section;
 * owners are marked. `memberships` undefined = still loading (renders nothing).
 */
export function UserProjects({ user, memberships }: { user: User; memberships?: UserMembership[] }) {
  if (memberships === undefined) return null;
  if (user.role === 'admin') return <span className="text-xs text-muted">All projects</span>;
  if (memberships.length === 0) return <span className="text-xs text-muted">Open projects only</span>;

  const sorted = [...memberships].sort((a, b) => a.projectName.localeCompare(b.projectName));
  const shown = sorted.slice(0, VISIBLE);
  const rest = sorted.slice(VISIBLE);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {shown.map((m) => (
        <Link key={m.projectId} to={`/projects/${m.projectId}/settings#access`} className="rounded-full">
          <Badge tone={m.role === 'owner' ? 'accent' : 'neutral'}>
            {m.projectName}
            {m.role === 'owner' && <span className="ml-1 opacity-70">owner</span>}
          </Badge>
        </Link>
      ))}
      {rest.length > 0 && (
        <Badge
          tone="neutral"
          aria-label={`${rest.length} more projects`}
          tip={rest.map((m) => `${m.projectName}${m.role === 'owner' ? ' (owner)' : ''}`).join(', ')}
        >
          +{rest.length}
        </Badge>
      )}
    </span>
  );
}
