/** Pure helpers of the standing-grant UI (CONTRACT "Standing grants"). */
import type { Decision, DecisionGrant } from '@awm/shared';

/** `YYYY-MM-DD` of `ms` in local time (the value of a date input). */
export function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The date a grant form starts with: 30 days from `now`. */
export const defaultGrantDate = (now = Date.now()): string => localDate(now + 30 * 86_400_000);

/** `validUntil` of a picked day: its local end, as UTC ISO; null when empty, invalid or already over. */
export function grantValidUntil(date: string, now = Date.now()): string | null {
  const end = new Date(`${date}T23:59:59.999`);
  return Number.isNaN(end.getTime()) || end.getTime() <= now ? null : end.toISOString();
}

export interface GrantState {
  label: 'active' | 'revoked' | 'expired' | 'superseded' | 'not active';
  /** Badge and dot tone. */
  tone: 'green' | 'red' | 'neutral';
}

/** What to show for a grant: its decision status stays `accepted` when revoked or expired, so that is not enough. */
export function grantState(grant: DecisionGrant, status: Decision['status'], now = Date.now()): GrantState {
  if (grant.revokedAt) return { label: 'revoked', tone: 'red' };
  if (status === 'superseded') return { label: 'superseded', tone: 'neutral' };
  if (Date.parse(grant.validUntil) <= now) return { label: 'expired', tone: 'neutral' };
  return grant.live ? { label: 'active', tone: 'green' } : { label: 'not active', tone: 'neutral' };
}
