import {
  type GateCheck,
  type GateCheckStep,
  type GateResult,
  type Project,
  type ReviewRecord,
  staleCommandGates,
} from '@awm/shared';
import { RelativeTime } from '@/components/common/RelativeTime';
import { LinkAnchor } from '@/components/task/LinkAnchor';
import { TaskSection } from '@/components/task/TaskSection';
import { GateChip, staleCommandsText } from '@/components/tasks/GateChip';
import { ReviewVerdictChip } from '@/components/tasks/ReviewVerdictChip';
import { Icon } from '@/components/ui/Icon';
import { useTick } from '@/hooks/useTick';
import { commitHref, type LinkProject } from '@/lib/links/repo';
import { cn } from '@/lib/utils';

/** Labels of the known gates (`GATE_NAMES`); a newer gate name (e.g. `review`) is shown as it is. */
const GATE_LABELS: Record<string, string> = {
  size: 'Size',
  protectedPaths: 'Protected paths',
  testChange: 'Test change',
  build: 'Build',
  test: 'Tests',
};

export const gateLabel = (gate: string) => GATE_LABELS[gate] ?? gate;

const STEP_LABELS: Record<GateCheckStep, string> = {
  push: 'git push',
  'pr-create': 'gh pr create',
  'pr-merge': 'gh pr merge',
  manual: 'awm-gate',
};

function ResultIcon({ status }: { status: GateResult['status'] }) {
  const label = status === 'pass' ? 'passed' : status === 'fail' ? 'failed' : 'skipped';
  return (
    <span role="img" aria-label={label} className="inline-flex w-3.5 justify-center">
      {status === 'pass' && <Icon name="check" className="size-3.5 text-green-text" />}
      {status === 'fail' && <Icon name="close" className="size-3.5 text-red-text" />}
      {status === 'skip' && <span className="text-muted">–</span>}
    </span>
  );
}

function ResultRow({ result }: { result: GateResult }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      <span className="mt-0.5 shrink-0">
        <ResultIcon status={result.status} />
      </span>
      <span className="shrink-0 font-medium">{gateLabel(result.gate)}</span>
      <span className={cn('min-w-0 break-words', result.status === 'fail' ? 'text-red-text' : 'text-muted')}>
        {result.detail}
      </span>
    </li>
  );
}

/** The recorded second-model review: verdict icon, focus and model, the counts, the reviewed sha and when. */
function ReviewRow({ review, project, now }: { review: ReviewRecord; project?: LinkProject; now: number }) {
  const pass = review.verdict === 'pass';
  return (
    <li className="flex flex-wrap items-start gap-x-2 gap-y-1 text-sm" aria-label="Review">
      <span className="mt-0.5 shrink-0">
        <ResultIcon status={pass ? 'pass' : 'fail'} />
      </span>
      <span className="shrink-0 font-medium">
        Review ({review.focus}, {review.model})
      </span>
      <span className={cn('min-w-0 break-words', pass ? 'text-muted' : 'text-red-text')}>
        {review.counts.confirmed} confirmed, {review.counts.uncertain} uncertain
      </span>
      <LinkAnchor
        href={commitHref(review.sha, project)}
        tip={review.sha}
        className="font-mono text-xs leading-5 text-muted"
        linkClassName="text-accent-text hover:underline"
      >
        {review.sha.slice(0, 7)}
      </LinkAnchor>
      <RelativeTime iso={review.reviewedAt} now={now} />
      {review.dirty && <span className="text-amber-text">uncommitted changes</span>}
    </li>
  );
}

/**
 * The task's latest gate check (CONTRACT "Gates"): one row per gate result and a footer with HEAD (a commit link when
 * the project has a repo URL), the base, the step, when it ran, "uncommitted changes" when it ran on a dirty tree and
 * "<gate> command changed" when the project's build / test command differs from the one the check ran with
 * (`project.gates`). `compact` (ReviewPanel) shows the chip and the failed gates only. A check with a second-model
 * `review` also gets a Review row (a stub check, `results` empty, shows nothing else). Renders nothing without a check.
 */
export function GateCheckSection({
  check,
  project,
  compact = false,
  latestCommitSha,
  openReviewCount = 0,
}: {
  check: GateCheck | null | undefined;
  project?: LinkProject & Partial<Pick<Project, 'gates'>>;
  compact?: boolean;
  /** Newest commit linked to the task (stale check of the review chip). */
  latestCommitSha?: string | null;
  /** Open `review:` subtasks (open-findings state of the review chip). */
  openReviewCount?: number;
}) {
  const now = useTick();
  if (!check) return null;
  const sha7 = check.sha.slice(0, 7);
  const review = check.review ?? null;
  const hasResults = check.results.length > 0;
  if (!hasResults && !review) return null;
  const gates = project?.gates;
  const stale = staleCommandGates(check, gates);
  const staleNote = stale.length > 0 && (
    <span className="text-amber-text">{staleCommandsText(stale)} changed since this check</span>
  );
  const reviewChip = (
    <ReviewVerdictChip check={check} latestCommitSha={latestCommitSha} openReviewCount={openReviewCount} />
  );
  if (compact) {
    const failed = check.results.filter((r) => r.status === 'fail');
    return (
      <div className="flex flex-col gap-1.5" aria-label={hasResults ? 'Gates' : 'Review'}>
        {hasResults && (
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
            Gates at {sha7}
            <GateChip check={check} gates={gates} />
            {check.dirty && <span className="text-amber-text">uncommitted changes</span>}
            {staleNote}
          </div>
        )}
        {review && (
          <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted" aria-label="Review">
            Review ({review.focus}, {review.model}) at {review.sha.slice(0, 7)}
            {reviewChip}
            <span className="font-normal">
              {review.counts.confirmed} confirmed, {review.counts.uncertain} uncertain
            </span>
            {review.dirty && <span className="text-amber-text">uncommitted changes</span>}
          </div>
        )}
        {failed.length > 0 && (
          <ul className="flex flex-col gap-1">
            {failed.map((r, i) => (
              <ResultRow key={`${r.gate}-${i}`} result={r} />
            ))}
          </ul>
        )}
      </div>
    );
  }
  const href = commitHref(check.sha, project);
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <GateChip check={check} gates={gates} />
      {reviewChip}
    </div>
  );
  return (
    <TaskSection headingId="gates-heading" title="Gates" actions={actions}>
      <ul className="flex flex-col gap-1.5">
        {check.results.map((r, i) => (
          <ResultRow key={`${r.gate}-${i}`} result={r} />
        ))}
        {review && <ReviewRow review={review} project={project} now={now} />}
      </ul>
      {hasResults && (
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          <span>
            HEAD{' '}
            <LinkAnchor
              href={href}
              tip={check.sha}
              className="font-mono"
              linkClassName="text-accent-text hover:underline"
            >
              {sha7}
            </LinkAnchor>
          </span>
          <span>vs {check.base}</span>
          <span>{STEP_LABELS[check.step] ?? check.step}</span>
          <RelativeTime iso={check.checkedAt} now={now} />
          {check.dirty && <span className="text-amber-text">uncommitted changes</span>}
          {staleNote}
        </p>
      )}
    </TaskSection>
  );
}
