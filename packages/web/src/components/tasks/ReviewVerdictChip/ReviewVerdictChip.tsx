import { type GateCheck, type ReviewState, reviewState } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';

/** Does the linked commit sha (maybe abbreviated) name the same commit as the recorded one? */
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/**
 * The freshness state of the recorded review (`reviewState` of @awm/shared): `latestCommitSha` is the newest commit
 * linked to the task (none = the stale check is skipped; the web does not know the worktree, so `dirty` is false).
 */
export function reviewChipState(
  check: Pick<GateCheck, 'review'> | null | undefined,
  latestCommitSha: string | null | undefined,
  openReviewCount: number,
): ReviewState {
  const review = check?.review;
  if (!review) return 'none';
  const latest = latestCommitSha ?? null;
  const sha = latest === null ? null : sameCommit(latest, review.sha) ? review.sha : latest;
  return reviewState(review, openReviewCount, sha, false);
}

/**
 * State chip (tint, 600, leading dot) of the task's recorded second-model review (CONTRACT "Gates"): green `review ok`, red `review failed` or
 * `review: N open` (confirmed findings still open as `review:` subtasks), amber `review stale` (a newer commit than
 * the reviewed one) or `review uncommitted` (it ran on uncommitted changes). Nothing without a review.
 */
export function ReviewVerdictChip({
  check,
  latestCommitSha,
  openReviewCount = 0,
  className,
}: {
  check: Pick<GateCheck, 'review'> | null | undefined;
  latestCommitSha?: string | null;
  openReviewCount?: number;
  className?: string;
}) {
  const review = check?.review;
  const state = reviewChipState(check, latestCommitSha, openReviewCount);
  if (!review || state === 'none') return null;
  const sha7 = review.sha.slice(0, 7);
  switch (state) {
    case 'failed':
      return (
        <Badge
          tone="red"
          semantic
          dot="red"
          className={className}
          tip={`${review.counts.confirmed} confirmed findings at ${sha7} (${review.focus} review by ${review.model})`}
        >
          review failed
        </Badge>
      );
    case 'open-findings':
      return (
        <Badge
          tone="red"
          semantic
          dot="red"
          className={className}
          tip={`${openReviewCount} open review: subtasks (${review.focus} review by ${review.model} at ${sha7})`}
        >
          {`review: ${openReviewCount} open`}
        </Badge>
      );
    case 'stale':
      return (
        <Badge
          tone="amber"
          semantic
          dot="amber"
          className={className}
          tip={`Reviewed ${sha7}, but newer commits were linked since`}
        >
          review stale
        </Badge>
      );
    case 'dirty':
      return (
        <Badge
          tone="amber"
          semantic
          dot="amber"
          className={className}
          tip={`The review at ${sha7} ran on uncommitted changes`}
        >
          review uncommitted
        </Badge>
      );
    default:
      return (
        <Badge
          tone="green"
          semantic
          dot="green"
          className={className}
          tip={`${review.focus} review by ${review.model} at ${sha7}`}
        >
          review ok
        </Badge>
      );
  }
}
