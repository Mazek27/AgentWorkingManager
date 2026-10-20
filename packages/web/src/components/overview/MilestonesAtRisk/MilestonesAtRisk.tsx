import type { OverviewMilestone } from '@awm/shared';
import { Link } from 'react-router';
import { CardHeader } from '@/components/common/CardHeader';
import { MilestoneRiskBadge } from '@/components/milestones/MilestoneRiskChip';
import { cardVariants } from '@/components/ui/Card';
import { Icon } from '@/components/ui/Icon';
import { projectTabHref } from '@/lib/nav/nav';
import { forecastSummary } from '@/lib/projects/forecast';

/** Section anchor: the "milestones at risk" stat tile links to `#milestones-at-risk`. */
export const MILESTONES_AT_RISK_ANCHOR = 'milestones-at-risk';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-10-20` -> `Oct 20` (date-only strings, no timezone shift); anything else is returned as is. */
function shortDay(ymd: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})/.exec(ymd);
  const month = m ? MONTHS[Number(m[1]) - 1] : undefined;
  return m && month ? `${month} ${Number(m[2])}` : ymd;
}

/** Row caption `Alpha · due Oct 20 · ETA Oct 24`; a missing part is left out, an unknown ETA falls back to `forecastSummary`. */
function caption(m: OverviewMilestone): string {
  const parts = [m.projectName];
  if (m.dueDate) parts.push(`due ${shortDay(m.dueDate)}`);
  if (m.etaDate) parts.push(`ETA ${shortDay(m.etaDate)}`);
  else parts.push(forecastSummary({ ...m, dueDate: null }));
  return parts.join(' · ');
}

/**
 * Overview card "Milestones at risk": in-card header with the count, one row per milestone (flag, name linking to the
 * project's Milestones tab, project / due / ETA caption, risk chip). Renders nothing without any.
 */
export function MilestonesAtRisk({ milestones }: { milestones: readonly OverviewMilestone[] }) {
  if (milestones.length === 0) return null;
  return (
    <section
      id={MILESTONES_AT_RISK_ANCHOR}
      aria-labelledby="overview-milestones-at-risk"
      className={cardVariants({ className: 'scroll-mt-4 overflow-hidden' })}
    >
      <CardHeader as="h2" id="overview-milestones-at-risk" title="Milestones at risk" count={milestones.length} />
      <ul className="divide-y divide-divider">
        {milestones.map((m) => (
          <li key={m.id} className="flex items-center gap-2.5 px-4 py-2.5 text-[13px]">
            <Icon name="flag" className="shrink-0 text-muted" />
            <Link to={projectTabHref(m.projectId, 'milestones')} className="min-w-0 flex-1 truncate hover:underline">
              {m.name}
            </Link>
            <span className="shrink-0 text-xs text-muted">{caption(m)}</span>
            <MilestoneRiskBadge risk={m.risk} uncertain={m.uncertain} tip={forecastSummary(m)} />
          </li>
        ))}
      </ul>
    </section>
  );
}
