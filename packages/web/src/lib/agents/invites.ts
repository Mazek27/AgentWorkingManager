import type { Invite } from '@awm/shared';
import { timeAgo } from '@/lib/format';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** `in 6 days`, `in 3 hours`, `in 12 minutes`, `soon` (under a minute) for a future instant. */
export function untilText(iso: string, now: number): string {
  const ms = Date.parse(iso) - now;
  if (Number.isNaN(ms)) return '';
  if (ms < MIN) return 'soon';
  const unit = (n: number, word: string) => `in ${n} ${word}${n === 1 ? '' : 's'}`;
  if (ms < HOUR) return unit(Math.floor(ms / MIN), 'minute');
  if (ms < DAY) return unit(Math.floor(ms / HOUR), 'hour');
  return unit(Math.floor(ms / DAY), 'day');
}

/**
 * Caption of an invite row: `expires in 6 days` (pending), `accepted 4d ago` (from `usedAt`), `expired 2d ago`,
 * `created 3d ago` for a revoked one.
 */
export function inviteCaption(
  invite: Pick<Invite, 'status' | 'usedAt' | 'expiresAt' | 'createdAt'>,
  now: number,
): string {
  switch (invite.status) {
    case 'pending':
      return `expires ${untilText(invite.expiresAt, now)}`;
    case 'accepted':
      return `accepted ${timeAgo(invite.usedAt ?? invite.createdAt, now)}`;
    case 'expired':
      return `expired ${timeAgo(invite.expiresAt, now)}`;
    default:
      return `created ${timeAgo(invite.createdAt, now)}`;
  }
}
