import type { ProjectMetrics } from '@awm/shared';
import { StatTile } from '@/components/ui/StatTile';
import { donePerWeek, estimateAccuracyPct, formatDays } from '@/lib/projects/metrics';

const DASH = '–';

/**
 * The five KPI tiles of the Metrics tab: done per week, median cycle time, lead time and WIP (not provided by the
 * server yet, so an en dash) and estimate accuracy. Five columns from `lg`, wrapping on narrower widths.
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
      <StatTile value={DASH} label="lead time" />
      <StatTile value={DASH} label="WIP" />
      <StatTile value={accuracy === null ? DASH : `${accuracy}%`} label="estimate accuracy" />
    </div>
  );
}
