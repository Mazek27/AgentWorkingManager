import type { ProjectMetrics } from '@awm/shared';
import { StatTile } from '@/components/ui/StatTile';
import { formatDuration } from '@/lib/format';

/** Duration tile value: `formatDuration`, or an en dash when the window has no completed cycle. */
const cycleText = (ms: number | null | undefined) => (ms != null ? formatDuration(ms) : '–');

/**
 * The four stat tiles of the Metrics tab (auto-fit `minmax(200px)` grid): tasks and subtasks completed in the
 * window, median and average cycle time (claim to done).
 */
export function MetricsTiles({ totals }: { totals: ProjectMetrics['totals'] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-3">
      <StatTile value={totals.tasksCompleted} label="Tasks completed" />
      <StatTile value={totals.subtasksCompleted} label="Subtasks completed" />
      <StatTile value={cycleText(totals.cycleMs.medianMs)} label="Median cycle" />
      <StatTile value={cycleText(totals.cycleMs.avgMs)} label="Average cycle" />
    </div>
  );
}
