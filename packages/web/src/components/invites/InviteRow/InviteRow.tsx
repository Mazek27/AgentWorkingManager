import type { Invite, InviteResult, InviteStatus } from '@awm/shared';
import { useResendInvite } from '@/api/queries';
import { MutationError } from '@/components/common/MutationError';
import { RelativeTime } from '@/components/common/RelativeTime';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import type { BadgeTone } from '@/lib/common/tones';
import { ROLE_LABELS } from '@/lib/agents/users';

const STATUS_TONE: Record<InviteStatus, BadgeTone> = { pending: 'accent', accepted: 'green', expired: 'amber', revoked: 'red' };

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
        <Badge tone={STATUS_TONE[invite.status]} semantic>
          {invite.status}
        </Badge>
        <span className="font-semibold">{ROLE_LABELS[invite.role]}</span>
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
