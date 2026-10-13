import { useMemo, useState } from 'react';
import type { Invite, InviteResult } from '@awm/shared';
import { useEmailFeature, useInvites, useMe, useMemberships, useProjects, useRevokeInvite } from '@/api/queries';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { MutationError } from '@/components/common/MutationError';
import { Card } from '@/components/ui/Card';
import { InviteForm } from '@/components/invites/InviteForm';
import { InviteLinkCard } from '@/components/invites/InviteLinkCard';
import { InviteRow } from '@/components/invites/InviteRow';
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
  const [issued, setIssued] = useState<{ result: InviteResult; email: string | null } | null>(null);

  const choices = useMemo(() => {
    if (isAdmin) return (projects.data ?? []).map((p) => ({ id: p.id, name: p.name }));
    return (memberships.data ?? []).filter((m) => m.userId === meId && m.role === 'owner').map((m) => ({ id: m.projectId, name: m.projectName }));
  }, [isAdmin, projects.data, memberships.data, meId]);

  if (!canInvite) return null;
  const list = invites.data ?? [];
  const show = (result: InviteResult, mail: string | null) => setIssued({ result, email: mail ?? result.invite.email });

  return (
    <section aria-label="Invites" className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold">Invite someone</h2>
      <Card as="div" className="p-4">
        <InviteForm isAdmin={isAdmin} projects={choices} showEmail={email} onCreated={show} />
      </Card>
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
      {list.length > 0 && (
        <Card as="ul" aria-label="Invites list">
          {list.map((i) => (
            <InviteRow key={i.id} invite={i} now={now} onLink={(r) => show(r, null)} onRevoke={confirm.ask} />
          ))}
        </Card>
      )}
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
    </section>
  );
}
