import type { MilestoneWithCounts } from '@awm/shared';

/** "3 of 8 done · 2 in progress · 1 in review · 1 blocked" (only the non-zero parts after the first). */
export function milestoneProgressText(c: MilestoneWithCounts['taskCounts']): string {
  if (c.total === 0) return 'no tasks';
  const parts = [`${c.done} of ${c.total} done`];
  if (c.in_progress > 0) parts.push(`${c.in_progress} in progress`);
  if (c.in_review > 0) parts.push(`${c.in_review} in review`);
  if (c.blocked > 0) parts.push(`${c.blocked} blocked`);
  return parts.join(' · ');
}
