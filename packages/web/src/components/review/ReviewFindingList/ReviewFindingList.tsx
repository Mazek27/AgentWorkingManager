import type { ReviewFinding, ReviewReport } from '@awm/shared';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { taskPath } from '@/lib/nav/hrefs';
import { groupReviewFindings, REVIEW_KIND_LABELS, REVIEW_KIND_TONES } from '@/lib/projects/review';

function FindingRow({ projectId, finding }: { projectId: string; finding: ReviewFinding }) {
  const title = finding.taskId ? (
    <Link to={taskPath(projectId, finding.taskId)} className="min-w-0 font-semibold hover:underline">
      {finding.title}
    </Link>
  ) : (
    <span className="min-w-0 font-semibold">{finding.title}</span>
  );
  return (
    <li className="flex flex-col gap-0.5 px-3.5 py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {title}
        {finding.ageDays !== undefined && <span className="text-xs text-muted">{finding.ageDays}d</span>}
      </div>
      {finding.kind === 'duplicate_title' && finding.otherTitle !== undefined && (
        <p className="text-xs text-muted">
          Similar to{' '}
          {finding.otherTaskId ? (
            <Link to={taskPath(projectId, finding.otherTaskId)} className="text-accent-text hover:underline">
              {finding.otherTitle}
            </Link>
          ) : (
            finding.otherTitle
          )}
          {finding.score !== undefined && ` (${Math.round(finding.score * 100)}%)`}
        </p>
      )}
      <p className="text-xs text-muted">{finding.detail}</p>
    </li>
  );
}

/**
 * Findings of a board review grouped by kind, each group with a count badge; rows link to the task (duplicates show
 * both titles). A kind with more findings than the report lists ends with "... and N more".
 */
export function ReviewFindingList({
  projectId,
  report,
}: {
  projectId: string;
  report: Pick<ReviewReport, 'counts' | 'findings'>;
}) {
  const groups = groupReviewFindings(report);
  if (groups.length === 0) return <p className="text-sm text-muted">No findings.</p>;
  return (
    <div className="flex flex-col gap-3">
      {groups.map((g) => (
        <section key={g.kind} aria-label={REVIEW_KIND_LABELS[g.kind]} className="flex flex-col gap-1.5">
          <h3 className="flex items-center gap-2 text-[13px] font-semibold">
            <Badge tone={REVIEW_KIND_TONES[g.kind]} semantic className="w-[118px] justify-center">
              {REVIEW_KIND_LABELS[g.kind]}
            </Badge>
            <span className="text-xs font-normal text-muted">{g.count}</span>
          </h3>
          <ul className={cardVariants({ className: 'divide-y divide-divider overflow-hidden' })}>
            {g.items.map((f, i) => (
              <FindingRow key={`${f.taskId ?? f.milestoneId ?? ''}-${i}`} projectId={projectId} finding={f} />
            ))}
            {g.more > 0 && <li className="px-3.5 py-2 text-xs text-muted">... and {g.more} more</li>}
          </ul>
        </section>
      ))}
    </div>
  );
}
