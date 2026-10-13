import { useState } from 'react';
import type { User, UserMembership, UserRole, UserTokenResult } from '@awm/shared';
import { useIssueUserToken, useUpdateUser } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from '@/components/ui/Popover';
import { Select } from '@/components/ui/Select';
import { ROLE_LABELS, userState } from '@/lib/agents/users';
import { ROLE_OPTIONS } from '@/components/users/AddUserForm';
import { UserEmailEditor } from '@/components/users/UserEmailEditor';
import { UserProjects } from '@/components/users/UserProjects';

/** Column template shared by the `UsersTable` header and every `UserRow`: Name, Projects, Role, Last seen, actions. */
export const USER_GRID = 'grid grid-cols-[minmax(0,1.3fr)_minmax(0,1.5fr)_130px_110px_150px] gap-4 px-[18px]';

const menuItem =
  'flex w-full items-center rounded-ctl px-2.5 py-1.5 text-left text-sm hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50';

/**
 * One row of the Users table (`USER_GRID`): name (+ "you" / "server token" chips), the projects the user can see, role
 * (select for someone who may manage users, else a chip), last seen and the actions: Login link and an overflow menu
 * (Edit email, Deactivate / Reactivate). The email editor opens in a line below the row. The bootstrap user (the
 * server token) has no actions besides the email: it stays an active admin.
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
  const [emailOpen, setEmailOpen] = useState(false);
  const state = userState(user);
  const editable = canManage && !user.isBootstrap;
  const deactivated = state === 'deactivated';
  return (
    <li className="border-b border-divider py-3.5 last:border-b-0">
      <div className={`${USER_GRID} items-center`}>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className={deactivated ? 'truncate text-muted line-through' : 'truncate font-semibold'}>{user.name}</span>
            {isMe && <Badge tone="accent">you</Badge>}
            {user.isBootstrap && <Badge tip="Signs in with the server token (~/.awm/token)">server token</Badge>}
            {deactivated && (
              <Badge tone="red" semantic dot="red">
                deactivated
              </Badge>
            )}
          </span>
          {user.email && <span className="truncate text-xs text-muted">{user.email}</span>}
        </span>
        <span className="flex min-w-0 items-center">
          <UserProjects user={user} memberships={projects} />
        </span>
        <span>
          {editable && !deactivated ? (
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
        <span className="flex items-center justify-end gap-1.5">
          {editable && !deactivated && (
            <Button size="xs" disabled={issue.isPending} onClick={() => issue.mutate(user.id, { onSuccess: onToken })}>
              Login link
            </Button>
          )}
          {canManage && (
            <Popover>
              <PopoverTrigger asChild>
                <Button variant="icon" aria-label={`More actions for ${user.name}`}>
                  <span aria-hidden="true">⋯</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-44">
                <PopoverClose asChild>
                  <button type="button" className={menuItem} onClick={() => setEmailOpen((v) => !v)}>
                    {emailOpen ? 'Hide email' : 'Edit email'}
                  </button>
                </PopoverClose>
                {editable &&
                  (deactivated ? (
                    <PopoverClose asChild>
                      <button
                        type="button"
                        className={menuItem}
                        disabled={update.isPending}
                        onClick={() => update.mutate({ id: user.id, patch: { active: true } })}
                      >
                        Reactivate
                      </button>
                    </PopoverClose>
                  ) : (
                    <PopoverClose asChild>
                      <button type="button" className={`${menuItem} text-red-text`} onClick={() => onDeactivate(user)}>
                        Deactivate
                      </button>
                    </PopoverClose>
                  ))}
              </PopoverContent>
            </Popover>
          )}
        </span>
      </div>
      {canManage && emailOpen && (
        <div className="px-[18px] pt-2">
          <UserEmailEditor user={user} />
        </div>
      )}
      <MutationError error={update.error ?? issue.error} conflict="At least one active admin must remain." />
    </li>
  );
}
