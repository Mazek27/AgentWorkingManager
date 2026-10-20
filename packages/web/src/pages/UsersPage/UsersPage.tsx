import type { User, UserMembership, UserTokenResult } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useMe, useMemberships, useUpdateUser, useUsers } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { MutationError } from '@/components/common/MutationError';
import { PageHeader } from '@/components/common/PageHeader';
import { SectionCard } from '@/components/common/SectionCard';
import { InvitesSection } from '@/components/invites/InvitesSection';
import { AddUserForm } from '@/components/users/AddUserForm';
import { LoginLinkCard } from '@/components/users/LoginLinkCard';
import { MailPanel } from '@/components/users/MailPanel';
import { StatusPanel } from '@/components/users/StatusPanel';
import { UserRow } from '@/components/users/UserRow';
import { UsersTable } from '@/components/users/UsersTable';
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
      <PageHeader title="Users" subtitle="People who can sign in to this board, their roles and project access." />
      {canManage && (
        <SectionCard title="Add user">
          <AddUserForm onCreated={setIssued} />
        </SectionCard>
      )}
      {issued && (
        <LoginLinkCard
          name={issued.user.name}
          url={loginUrl(window.location.origin, issued.loginPath)}
          onDismiss={() => setIssued(null)}
        />
      )}
      <InvitesSection />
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
        <UsersTable>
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
        </UsersTable>
      )}
      {canManage && <StatusPanel now={now} />}
      {canManage && <MailPanel now={now} />}
      <ConfirmDialog
        {...deactivate.dialogProps}
        title={`Deactivate ${deactivate.target?.name ?? 'user'}?`}
        confirmLabel="Deactivate"
        pendingLabel="Deactivating…"
        danger
        mutation={update}
        onConfirm={() => {
          if (deactivate.target)
            update.mutate({ id: deactivate.target.id, patch: { active: false } }, { onSuccess: deactivate.close });
        }}
      >
        Their login link stops working at once. Their name stays on what they wrote; you can reactivate them later.
      </ConfirmDialog>
    </div>
  );
}
