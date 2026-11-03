import type { ProjectMetrics } from '@awm/shared';
import { StatTile } from '@/components/ui/StatTile';
import { donePerWeek, estimateAccuracyPct, formatDays } from '@/lib/projects/metrics';

const DASH = '–';

/**
 * The five KPI tiles of the Metrics tab: done per week, median cycle time, median lead time (`totals.leadMs`), WIP (`totals.wip`, tasks in progress now) and
 * estimate accuracy; an en dash where the server omits a value. Five columns from `lg`, wrapping on narrower widths.
 */
export function MetricsTiles({
  totals,
  throughput,
  estimates,
}: {
  totals: ProjectMetrics['totals'];
  throughput: ProjectMetrics['throughput'];
  estimates: ProjectMetrics['estimates'];
}) {
  const perWeek = donePerWeek(throughput.buckets);
  const accuracy = estimateAccuracyPct(estimates.total);
  return (
    <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 lg:grid-cols-5">
      <StatTile value={perWeek ?? DASH} label="done / week" />
      <StatTile value={formatDays(totals.cycleMs.medianMs)} label="cycle time" />
      <StatTile value={formatDays(totals.leadMs?.medianMs)} label="lead time" />
      <StatTile value={totals.wip ?? DASH} label="WIP" />
      <StatTile value={accuracy ?? DASH} format={{ style: 'unit', unit: 'percent' }} label="estimate accuracy" />
    </div>
  );
}
