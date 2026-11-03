import type { Invite, InviteResult } from '@awm/shared';
import { useMemo, useState } from 'react';
import { useEmailFeature, useInvites, useMe, useMemberships, useProjects, useRevokeInvite } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { TeamInvite } from '@/components/common/illustrations';
import { MutationError } from '@/components/common/MutationError';
import { SectionCard } from '@/components/common/SectionCard';
import { InviteLinkCard } from '@/components/invites/InviteLinkCard';
import { InviteRow } from '@/components/invites/InviteRow';
import { NewInviteDialog } from '@/components/invites/NewInviteDialog';
import { Button } from '@/components/ui/Button';
import { useConfirm } from '@/hooks/useConfirm';
import { useTick } from '@/hooks/useTick';

/**
 * Invites on the Users page (CONTRACT "Invites"): create a single-use, expiring link, list the invites, resend or
 * revoke. Shown when `AuthMe.canInvite`; an admin sees all invites, a project owner his own for the projects he owns.
 */
export function InvitesSection() {
  const me = useMe();
  const canInvite = me.data?.canInvite ?? false;
  const isAdmin = me.data?.canManageUsers ?? false;
  const meId = me.data?.user?.id ?? null;
  const invites = useInvites(canInvite);
  const projects = useProjects();
  const memberships = useMemberships();
  const email = useEmailFeature();
  const revoke = useRevokeInvite();
  const confirm = useConfirm<Invite>();
  const now = useTick();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [issued, setIssued] = useState<{ result: InviteResult; email: string | null } | null>(null);

  const choices = useMemo(() => {
    if (isAdmin) return (projects.data ?? []).map((p) => ({ id: p.id, name: p.name }));
    return (memberships.data ?? [])
      .filter((m) => m.userId === meId && m.role === 'owner')
      .map((m) => ({ id: m.projectId, name: m.projectName }));
  }, [isAdmin, projects.data, memberships.data, meId]);

  if (!canInvite) return null;
  const list = invites.data ?? [];
  const show = (result: InviteResult, mail: string | null) => setIssued({ result, email: mail ?? result.invite.email });

  return (
    <SectionCard
      title="Invites"
      headingId="h-invites"
      padding="none"
      action={
        <Button size="sm" onClick={() => setDialogOpen(true)}>
          New invite link
        </Button>
      }
    >
      <div className="flex flex-col gap-3 px-5 pb-5">
        {issued && (
          <InviteLinkCard
            url={window.location.origin + issued.result.linkPath}
            emailed={issued.result.emailed}
            emailError={issued.result.emailError}
            email={issued.email ?? issued.result.invite.email}
            onDismiss={() => setIssued(null)}
          />
        )}
        <MutationError error={invites.error} />
        {list.length > 0 ? (
          <ul aria-label="Invites list" className="flex flex-col">
            {list.map((i) => (
              <InviteRow key={i.id} invite={i} now={now} onLink={(r) => show(r, null)} onRevoke={confirm.ask} />
            ))}
          </ul>
        ) : (
          <EmptyState title="No invites yet." illustration={<TeamInvite className="h-auto w-full" />} />
        )}
      </div>
      <NewInviteDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        isAdmin={isAdmin}
        projects={choices}
        showEmail={email}
        onCreated={show}
      />
      <ConfirmDialog
        {...confirm.dialogProps}
        title="Revoke this invite?"
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        danger
        mutation={revoke}
        onConfirm={() => {
          if (confirm.target) revoke.mutate(confirm.target.id, { onSuccess: confirm.close });
        }}
      >
        The link stops working at once. You can create a new invite later.
      </ConfirmDialog>
    </SectionCard>
  );
}
