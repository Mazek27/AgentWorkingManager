import { Link } from 'react-router';
import { useReviewSettings } from '@/api/queries';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { projectTabHref } from '@/lib/nav/nav';
import { taskPath } from '@/lib/nav/hrefs';
import { REVIEW_KIND_LABELS, REVIEW_KIND_TONES } from '@/lib/projects/review';

/** Findings listed on the card; the rest is behind the link to the project's Board review settings. */
export const REVIEW_CARD_ITEMS = 5;

/**
 * Overview card of one project's last board review run (`lastResult` of its settings, refreshed by "Run now" and the
 * schedule; projects that never ran a review show nothing): the total and the top findings, linking to the tasks and to
 * Settings > Board review. Renders nothing while loading, on an error or without findings.
 */
export function ReviewCard({ projectId, projectName }: { projectId: string; projectName: string }) {
  const settings = useReviewSettings(projectId);
  const data = settings.data?.lastResult;
  if (!data || data.total === 0) return null;
  const top = data.findings.items.slice(0, REVIEW_CARD_ITEMS);
  const headingId = `overview-review-${projectId}`;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={headingId} className="text-sm font-semibold">
          Board review · {projectName} · {data.total}
        </h2>
        <Link to={{ pathname: projectTabHref(projectId, 'settings'), hash: '#board-review' }} className="text-xs text-accent-text hover:underline">
          Review settings
        </Link>
      </div>
      <ul className={cardVariants({ className: 'divide-y divide-divider overflow-hidden' })}>
        {top.map((f, i) => (
          <li key={`${f.kind}-${f.taskId ?? f.milestoneId ?? ''}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5">
            <Badge tone={REVIEW_KIND_TONES[f.kind]} semantic className="w-[118px] justify-center">
              {REVIEW_KIND_LABELS[f.kind]}
            </Badge>
            {f.taskId ? (
              <Link to={taskPath(projectId, f.taskId)} className="min-w-0 font-semibold hover:underline">
                {f.title}
              </Link>
            ) : (
              <span className="min-w-0 font-semibold">{f.title}</span>
            )}
            <span className="text-xs text-muted">{f.detail}</span>
          </li>
        ))}
        {data.total > top.length && <li className="px-3.5 py-2 text-xs text-muted">... and {data.total - top.length} more</li>}
      </ul>
    </section>
  );
}
