import type { Invite, InviteResult, InviteStatus } from '@awm/shared';
import { useResendInvite } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { CheckIcon } from '@/components/common/BadgeIcons';
import type { BadgeProps } from '@/components/ui/Badge';
import { ROLE_LABELS } from '@/lib/agents/users';

/** State family: pending amber dot, accepted green check, expired neutral dot, revoked red dot. */
const STATUS_CHIP: Record<InviteStatus, Pick<BadgeProps, 'tone' | 'dot' | 'icon'>> = {
  pending: { tone: 'amber', dot: 'amber' },
  accepted: { tone: 'green', icon: <CheckIcon /> },
  expired: { tone: 'neutral', dot: 'neutral' },
  revoked: { tone: 'red', dot: 'red' },
};

/** One invite: status, role, projects, e-mail, who and when, plus Resend (pending / expired) and Revoke (pending). */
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
  const showExpiry = live || invite.status === 'expired';
  return (
    <li className="flex flex-col gap-1 border-t border-line px-4 py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Badge {...STATUS_CHIP[invite.status]} semantic>
          {invite.status}
        </Badge>
        <Badge>{ROLE_LABELS[invite.role]}</Badge>
        <span className="min-w-0 flex-1 truncate text-sm text-muted">
          {invite.projects.length > 0 ? invite.projects.map((p) => p.name).join(', ') : 'no projects'}
          {invite.email ? ` · ${invite.email}` : ''}
        </span>
        <span className="text-xs text-muted">
          {invite.createdBy ? `by ${invite.createdBy.name} · ` : ''}
          {live ? 'expires ' : invite.status === 'expired' ? 'expired ' : 'created '}
          <RelativeTime iso={showExpiry ? invite.expiresAt : invite.createdAt} now={now} />
        </span>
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
