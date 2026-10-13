import { Link } from 'react-router';
import { estimateMinutes, formatEstimate, formatMinutes, type Estimate } from '@awm/shared';
import { Badge } from '@/components/ui/Badge';
import { Tip } from '@/components/ui/Tooltip';
import { MetricsRow } from '@/components/metrics/MetricsRow';
import { taskPath } from '@/lib/nav/hrefs';

/**
 * One completed, estimated task of the Estimate-accuracy card: `key · title (link) · estimate chip · estimated time ·
 * actual time`. The actual chip is amber (`tone="amber" ring`) when it exceeds the estimate.
 */
export function EstimateTaskRow({
  projectId,
  taskId,
  taskKey,
  title,
  estimate,
  actualMinutes,
}: {
  projectId: string;
  taskId: string;
  taskKey?: string | null;
  title: string;
  estimate: Estimate;
  actualMinutes: number;
}) {
  const est = estimateMinutes(estimate);
  return (
    <MetricsRow
      rowKey={taskKey}
      title={
        <Tip content={title}>
          <Link to={taskPath(projectId, taskId)} className="hover:text-accent">
            {title}
          </Link>
        </Tip>
      }
    >
      <Badge mono ring>
        {formatEstimate(estimate)}
      </Badge>
      <Badge mono ring>
        {formatMinutes(est)}
      </Badge>
      <Badge mono ring tone={actualMinutes > est ? 'amber' : 'neutral'}>
        {formatMinutes(actualMinutes)}
      </Badge>
    </MetricsRow>
  );
}
