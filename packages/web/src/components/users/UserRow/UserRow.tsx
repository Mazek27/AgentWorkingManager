import { useState } from 'react';
import type { User, UserMembership, UserRole, UserTokenResult } from '@awm/shared';
import { useIssueUserToken, useUpdateUser } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { ROLE_LABELS, userState } from '@/lib/agents/users';
import { ROLE_OPTIONS } from '@/components/users/AddUserForm';
import { UserProjects } from '@/components/users/UserProjects';

/**
 * One row of the Users page: name (+ "you" / "server token" chips), the projects the user can see (a column on wide
 * screens, its own line on phones), role, last seen and, for someone who may manage users, the role select, New login
 * link and Deactivate / Reactivate. The bootstrap user (the server token) has no actions besides renaming elsewhere:
 * it stays an active admin.
 */
export function UserRow({
  user,
  isMe,
  canManage,
  now,
  projects,
  onToken,
  onDeactivate,
}: {
  user: User;
  isMe: boolean;
  canManage: boolean;
  now: number;
  /** This user's memberships (the page groups `useMemberships()` by user); undefined while loading. */
  projects?: UserMembership[];
  onToken: (result: UserTokenResult) => void;
  /** Asks for confirmation before deactivating (the page owns the dialog). */
  onDeactivate: (user: User) => void;
}) {
  const update = useUpdateUser();
  const issue = useIssueUserToken();
  const state = userState(user);
  const editable = canManage && !user.isBootstrap;
  return (
    <li className="flex flex-col gap-1 border-t border-line px-4 py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span className={state === 'deactivated' ? 'truncate text-muted line-through' : 'truncate font-semibold'}>{user.name}</span>
          {isMe && <Badge tone="accent">you</Badge>}
          {user.isBootstrap && <Badge tip="Signs in with the server token (~/.awm/token)">server token</Badge>}
          {state === 'deactivated' && <Badge tone="red" semantic dot="red">
              deactivated
            </Badge>}
        </span>
        <span className="flex min-w-0 max-w-full basis-full items-center sm:basis-auto sm:max-w-[320px]">
          <UserProjects user={user} memberships={projects} />
        </span>
        <span className="text-xs text-muted">
          {user.lastSeenAt ? (
            <>
              seen <RelativeTime iso={user.lastSeenAt} now={now} />
            </>
          ) : (
            'never signed in'
          )}
        </span>
        {editable && state !== 'deactivated' ? (
          <Select
            aria-label={`Role of ${user.name}`}
            value={user.role}
            onValueChange={(role: UserRole) => update.mutate({ id: user.id, patch: { role } })}
            options={ROLE_OPTIONS}
            disabled={update.isPending}
            className="w-auto"
          />
        ) : (
          <Badge>{ROLE_LABELS[user.role]}</Badge>
        )}
        {editable && state !== 'deactivated' && (
          <Button size="xs" disabled={issue.isPending} onClick={() => issue.mutate(user.id, { onSuccess: onToken })}>
            New login link
          </Button>
        )}
        {editable &&
          (state === 'deactivated' ? (
            <Button size="xs" disabled={update.isPending} onClick={() => update.mutate({ id: user.id, patch: { active: true } })}>
              Reactivate
            </Button>
          ) : (
            <Button size="xs" variant="danger" onClick={() => onDeactivate(user)}>
              Deactivate
            </Button>
          ))}
      </div>
      {canManage ? (
        <EmailEditor user={user} />
      ) : (
        user.email && <span className="text-xs text-muted">{user.email}</span>
      )}
      <MutationError error={update.error ?? issue.error} conflict="At least one active admin must remain." />
    </li>
  );
}

/** Admin-only inline email edit: Input + Save; an empty field clears the address. */
function EmailEditor({ user }: { user: User }) {
  const update = useUpdateUser();
  const [value, setValue] = useState(user.email ?? '');
  const next = value.trim() === '' ? null : value.trim();
  const dirty = next !== user.email;
  return (
    <form
      aria-label={`Email of ${user.name}`}
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !update.isPending) update.mutate({ id: user.id, patch: { email: next } });
      }}
    >
      <Input
        type="email"
        aria-label={`Email address of ${user.name}`}
        placeholder="no email"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-64 max-w-full"
      />
      <Button type="submit" size="xs" disabled={!dirty || update.isPending}>
        Save email
      </Button>
      <MutationError error={update.error} conflict="This email is already used by another user." />
    </form>
  );
}
