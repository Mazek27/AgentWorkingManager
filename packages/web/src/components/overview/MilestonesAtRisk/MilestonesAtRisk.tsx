import { Link } from 'react-router';
import type { OverviewMilestone } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { cardVariants } from '@/components/ui/Card';
import { forecastSummary, riskLabel, riskTone } from '@/lib/projects/forecast';
import { projectTabHref } from '@/lib/nav/nav';

/** Section anchor: the "milestones at risk" stat tile links to `#milestones-at-risk`. */
export const MILESTONES_AT_RISK_ANCHOR = 'milestones-at-risk';

/**
 * Overview section "Milestones at risk · N": one row per milestone (name, project, risk chip, ETA against the due
 * date) linking to the project's Milestones tab. Renders nothing without any.
 */
export function MilestonesAtRisk({ milestones }: { milestones: readonly OverviewMilestone[] }) {
  if (milestones.length === 0) return null;
  return (
    <section id={MILESTONES_AT_RISK_ANCHOR} aria-labelledby="overview-milestones-at-risk" className="flex scroll-mt-4 flex-col gap-2">
      <h2 id="overview-milestones-at-risk" className="text-sm font-semibold text-amber-text">
        Milestones at risk · {milestones.length}
      </h2>
      <ul className={cardVariants({ className: 'divide-y divide-divider overflow-hidden' })}>
        {milestones.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5">
            <Link to={projectTabHref(m.projectId, 'milestones')} className="min-w-0 font-semibold hover:underline">
              {m.name}
            </Link>
            <Badge tone={riskTone(m.risk)} semantic>
              {riskLabel(m.risk)}
              {m.uncertain ? ' ?' : ''}
            </Badge>
            <span className="text-xs text-muted">
              {m.projectName} · {m.open} open · {forecastSummary(m)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
