import type { PrChecks, PrState, PrStatus } from '@awm/shared';
import type { BadgeTone, DotTone } from '@/lib/common/tones';
import { timeAgo } from '@/lib/format';

/** Chip tone per PR state (CONTRACT "PR status"): draft grey, open green, merged purple, closed red. */
export const PR_STATE_TONE: Record<PrState, BadgeTone> = {
  draft: 'neutral',
  open: 'green',
  merged: 'purple',
  closed: 'red',
};

/** Dot of a PR chip without a CI result (the state's own deep colour). */
export const PR_STATE_DOT: Record<PrState, DotTone> = {
  draft: 'todo',
  open: 'green',
  merged: 'purple',
  closed: 'red',
};

/** CI dot tone; `none` has no dot. */
export const PR_CHECKS_TONE: Record<Exclude<PrChecks, 'none'>, DotTone> = {
  success: 'green',
  pending: 'amber',
  failure: 'red',
};

export const PR_CHECKS_TEXT: Record<PrChecks, string> = {
  none: 'No checks',
  pending: 'Checks pending',
  success: 'Checks passed',
  failure: 'Checks failed',
};

/** A row never fetched successfully (no access, deleted PR, ...): shown as "unknown". */
export const prStatusUnknown = (s: Pick<PrStatus, 'checkedAt'>): boolean => s.checkedAt === null;

/**
 * Tooltip of a PR status chip: `Merged · Checks failed, updated 3 minutes ago`, plus the last fetch error on its own
 * line (`Last refresh failed: ...`); an unknown row shows only the error.
 */
export function prStatusTip(s: PrStatus, now: number): string {
  const error = s.error ? `Last refresh failed: ${s.error}` : null;
  if (prStatusUnknown(s)) return error ?? 'Status unknown';
  const state = `${s.state[0]!.toUpperCase()}${s.state.slice(1)}`;
  const checks = s.state === 'open' || s.state === 'draft' ? ` · ${PR_CHECKS_TEXT[s.checks]}` : '';
  const line = `${state}${checks}, updated ${timeAgo(s.checkedAt!, now)}`;
  return error ? `${line}\n${error}` : line;
}

/**
 * Caption after a PR's state chip: `Checks passed · updated 3m ago` (checks only while open / draft), `updated 3m ago`
 * for merged / closed; an unknown row shows its last error. `failed` = red text (failed checks).
 */
export function prStatusCaption(s: PrStatus, now: number): { text: string; failed: boolean } {
  if (prStatusUnknown(s)) return { text: s.error ?? 'Status unknown', failed: false };
  const live = s.state === 'open' || s.state === 'draft';
  const checks = live && s.checks !== 'none' ? `${PR_CHECKS_TEXT[s.checks]} · ` : '';
  return { text: `${checks}updated ${timeAgo(s.checkedAt!, now)}`, failed: live && s.checks === 'failure' };
}
