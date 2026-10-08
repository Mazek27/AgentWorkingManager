import { useSearchParams } from 'react-router';
import { useProjectMetrics } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { AgentsCard } from '@/components/metrics/AgentsCard';
import { TimeInStatusCard } from '@/components/metrics/TimeInStatusCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { StatTile } from '@/components/ui/StatTile';
import { DEFAULT_METRICS_RANGE, METRICS_RANGES, parseMetricsRange, type MetricsRange } from '@/lib/metrics';
import { formatDuration } from '@/lib/format';

const RANGE_TITLES: Record<MetricsRange, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'Everything (up to 366 days)',
};

/**
 * `/projects/:id/metrics` (CONTRACT "Metrics"): window control in the tab bar (URL `?range=`), four stat tiles,
 * the Time-in-status card and the Agents card. The query refetches every 60 s and on `activity.added` /
 * `agent.changed`.
 */
export function MetricsPage() {
  const { project } = useProjectLayout();
  const [searchParams, setSearchParams] = useSearchParams();
  const range = parseMetricsRange(searchParams.get('range'));
  const metrics = useProjectMetrics(project.id, range, false);

  const setRange = (r: MetricsRange) =>
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (r === DEFAULT_METRICS_RANGE) next.delete('range');
        else next.set('range', r);
        return next;
      },
      { replace: true },
    );

  const data = metrics.data;
  const now = data ? Date.parse(data.generatedAt) : Date.now();
  const cycle = data?.totals.cycleMs;

  return (
    <div className="flex flex-col gap-[18px]">
      <TabBarSlot>
        <SegmentedControl
          aria-label="Metrics window"
          options={METRICS_RANGES.map((r) => ({ id: r.id, label: r.label, title: RANGE_TITLES[r.id] }))}
          value={range}
          onChange={setRange}
        />
      </TabBarSlot>

      {metrics.isPending && <Loading />}
      {metrics.error && !data && <EmptyState title="Could not load metrics" description={metrics.error.message} />}
      {data && (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-3">
            <StatTile value={data.totals.tasksCompleted} label="Tasks completed" />
            <StatTile value={data.totals.subtasksCompleted} label="Subtasks completed" />
            <StatTile value={cycle?.medianMs != null ? formatDuration(cycle.medianMs) : '–'} label="Median cycle" />
            <StatTile value={cycle?.avgMs != null ? formatDuration(cycle.avgMs) : '–'} label="Average cycle" />
          </div>
          <div className="flex flex-wrap items-start gap-5">
            <TimeInStatusCard projectId={project.id} range={range} data={data} />
            <AgentsCard agents={data.agents} now={now} />
          </div>
        </>
      )}
    </div>
  );
}
