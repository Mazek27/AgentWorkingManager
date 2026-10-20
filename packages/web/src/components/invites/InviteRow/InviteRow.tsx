import type { Invite, InviteResult, InviteStatus } from '@awm/shared';
import { useResendInvite } from '@/api/queries';
import { CheckIcon } from '@/components/common/BadgeIcons';
import { MutationError } from '@/components/common/MutationError';
import type { BadgeProps } from '@/components/ui/Badge';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { inviteCaption } from '@/lib/agents/invites';
import { ROLE_LABELS } from '@/lib/agents/users';

/** State family: pending amber dot, accepted green check, expired neutral dot, revoked red dot. */
const STATUS_CHIP: Record<InviteStatus, Pick<BadgeProps, 'tone' | 'dot' | 'icon'>> = {
  pending: { tone: 'amber', dot: 'amber' },
  accepted: { tone: 'green', icon: <CheckIcon /> },
  expired: { tone: 'neutral', dot: 'neutral' },
  revoked: { tone: 'red', dot: 'red' },
};

/**
 * One invite (V15): mono e-mail (150px) · role chip · caption (`expires in 6 days` / `accepted 4d ago` / `expired 2d ago`) ·
 * projects and issuer · status chip, then Resend (pending / expired) and Revoke (pending) at the row end.
 */
export function InviteRow({
  invite,
  now,
  onLink,
  onRevoke,
}: {
  invite: Invite;
  now: number;
  /** A resend produced a new one-time link. */
  onLink: (result: InviteResult) => void;
  /** Asks for confirmation before revoking (the section owns the dialog). */
  onRevoke: (invite: Invite) => void;
}) {
  const resend = useResendInvite();
  const live = invite.status === 'pending';
  const canResend = live || invite.status === 'expired';
  const detail = [
    invite.projects.length > 0 ? invite.projects.map((p) => p.name).join(', ') : 'no projects',
    invite.createdBy ? `by ${invite.createdBy.name}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <li className="flex flex-col gap-1 border-t border-line py-2.5 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <span className="w-[150px] shrink-0 truncate font-mono text-xs">{invite.email ?? 'no e-mail'}</span>
        <Badge>{ROLE_LABELS[invite.role]}</Badge>
        <span className="text-xs text-muted">{inviteCaption(invite, now)}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted">{detail}</span>
        <Badge {...STATUS_CHIP[invite.status]} semantic>
          {invite.status}
        </Badge>
        {canResend && (
          <Button size="xs" disabled={resend.isPending} onClick={() => resend.mutate(invite.id, { onSuccess: onLink })}>
            Resend
          </Button>
        )}
        {live && (
          <Button size="xs" variant="danger" onClick={() => onRevoke(invite)}>
            Revoke
          </Button>
        )}
      </div>
      <MutationError error={resend.error} conflict="This invite can no longer be resent." />
    </li>
  );
}
