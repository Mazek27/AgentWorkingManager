import { useMemo, useState } from 'react';
import type { User, UserMembership, UserTokenResult } from '@awm/shared';
import { useMe, useMemberships, useUpdateUser, useUsers } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { PageHeader } from '@/components/common/PageHeader';
import { Card } from '@/components/ui/Card';
import { InvitesSection } from '@/components/invites/InvitesSection';
import { AddUserForm } from '@/components/users/AddUserForm';
import { MailPanel } from '@/components/users/MailPanel';
import { LoginLinkCard } from '@/components/users/LoginLinkCard';
import { UserRow } from '@/components/users/UserRow';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';
import { loginUrl } from '@/lib/agents/users';

/** Memberships grouped by user id (the page hands each row its own list). */
function groupByUser(rows: UserMembership[] | undefined): Map<string, UserMembership[]> {
  const byUser = new Map<string, UserMembership[]>();
  for (const row of rows ?? []) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
  return byUser;
}

/**
 * `/users` (CONTRACT "Users"): the named people of this board. Everyone sees the list; an admin (or the anonymous
 * local owner) adds users, hands out login links, changes roles and deactivates. A new link is shown once.
 */
export function UsersPage() {
  const users = useUsers();
  const memberships = useMemberships();
  const me = useMe();
  const now = useTick();
  const update = useUpdateUser();
  const deactivate = useConfirm<User>();
  const [issued, setIssued] = useState<UserTokenResult | null>(null);

  const canManage = me.data?.canManageUsers ?? false;
  const meId = me.data?.user?.id ?? null;
  const list = users.data ?? [];
  const projectsByUser = useMemo(() => groupByUser(memberships.data), [memberships.data]);

  return (
    <div className="flex max-w-[860px] flex-col gap-5">
      <PageHeader
        title="Users"
        subtitle="People who use this board. Each one signs in with their own login link; questions can be addressed to one of them. Admins see every project; others see open projects and the restricted ones they are members of."
      />
      {canManage && (
        <Card as="section" aria-label="Add a user" className="p-4">
          <AddUserForm onCreated={setIssued} />
        </Card>
      )}
      {issued && (
        <LoginLinkCard name={issued.user.name} url={loginUrl(window.location.origin, issued.loginPath)} onDismiss={() => setIssued(null)} />
      )}
      <InvitesSection />
      {canManage && <MailPanel now={now} />}
      {users.isPending && <Loading />}
      <MutationError error={users.error} />
      {!users.isPending && !users.error && list.length === 0 && (
        <EmptyState
          title="No named users yet"
          description={
            canManage
              ? 'Add the people who use this board; each gets a login link. Their names then show on notes, messages and answers.'
              : 'An admin can add the people who use this board.'
          }
        />
      )}
      {list.length > 0 && (
        <Card as="ul" aria-label="Users">
          {list.map((u) => (
            <UserRow
              key={u.id}
              user={u}
              isMe={u.id === meId}
              canManage={canManage}
              now={now}
              projects={memberships.data ? (projectsByUser.get(u.id) ?? []) : undefined}
              onToken={setIssued}
              onDeactivate={deactivate.ask}
            />
          ))}
        </Card>
      )}
      <ConfirmDialog
        {...deactivate.dialogProps}
        title={`Deactivate ${deactivate.target?.name ?? 'user'}?`}
        confirmLabel="Deactivate"
        pendingLabel="Deactivating…"
        danger
        mutation={update}
        onConfirm={() => {
          if (deactivate.target) update.mutate({ id: deactivate.target.id, patch: { active: false } }, { onSuccess: deactivate.close });
        }}
      >
        Their login link stops working at once. Their name stays on what they wrote; you can reactivate them later.
      </ConfirmDialog>
    </div>
  );
}
