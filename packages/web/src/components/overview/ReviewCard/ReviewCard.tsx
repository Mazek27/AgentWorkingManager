import { Link } from 'react-router';
import { useReviewSettings } from '@/api/queries';
import { CardHeader } from '@/components/common/CardHeader';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { projectTabHref } from '@/lib/nav/nav';
import { taskPath } from '@/lib/nav/hrefs';
import { REVIEW_KIND_LABELS, REVIEW_KIND_TONES } from '@/lib/projects/review';

/** Findings listed on the card; the rest is behind the link to the project's Board review settings. */
export const REVIEW_CARD_ITEMS = 5;

/**
 * Overview card of one project's last board review run (`lastResult` of its settings, refreshed by "Run now" and the
 * schedule; projects that never ran a review show nothing): in-card header with the finding count and the settings
 * link, then the top findings (kind chip, task key in mono when the finding carries one, title linking to the task,
 * detail). Renders nothing while loading, on an error or without findings.
 */
export function ReviewCard({ projectId, projectName }: { projectId: string; projectName: string }) {
  const settings = useReviewSettings(projectId);
  const data = settings.data?.lastResult;
  if (!data || data.total === 0) return null;
  const top = data.findings.items.slice(0, REVIEW_CARD_ITEMS);
  const headingId = `overview-review-${projectId}`;
  return (
    <section aria-labelledby={headingId} className={cardVariants({ className: 'overflow-hidden' })}>
      <CardHeader
        as="h2"
        id={headingId}
        title={`Board review · ${projectName}`}
        count={data.total === 1 ? '1 finding' : `${data.total} findings`}
        action={
          <Link to={{ pathname: projectTabHref(projectId, 'settings'), hash: '#board-review' }} className="text-xs font-normal text-accent-text hover:underline">
            Review settings
          </Link>
        }
      />
      <ul className="divide-y divide-divider">
        {top.map((f, i) => (
          <li key={`${f.kind}-${f.taskId ?? f.milestoneId ?? ''}-${i}`} className="flex items-center gap-2.5 px-4 py-2.5 text-[13px]">
            <Badge tone={REVIEW_KIND_TONES[f.kind]} semantic className="w-[118px] shrink-0 justify-center">
              {REVIEW_KIND_LABELS[f.kind]}
            </Badge>
            {f.taskKey && <span className="shrink-0 font-mono text-[11px] text-muted">{f.taskKey}</span>}
            {f.taskId ? (
              <Link to={taskPath(projectId, f.taskId)} className="min-w-0 flex-1 truncate hover:underline">
                {f.title}
              </Link>
            ) : (
              <span className="min-w-0 flex-1 truncate">{f.title}</span>
            )}
            <span className="max-w-[40%] min-w-0 truncate text-xs text-muted">{f.detail}</span>
          </li>
        ))}
        {data.total > top.length && <li className="px-4 py-2.5 text-xs text-muted">... and {data.total - top.length} more</li>}
      </ul>
    </section>
  );
}
