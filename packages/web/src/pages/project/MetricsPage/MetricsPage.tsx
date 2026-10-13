import { useProjectMetrics } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { AgentsCard } from '@/components/metrics/AgentsCard';
import { MetricsTiles } from '@/components/metrics/MetricsTiles';
import { EstimateAccuracyCard } from '@/components/metrics/EstimateAccuracyCard';
import { StepEffortCard } from '@/components/metrics/StepEffortCard';
import { TimeInStatusCard } from '@/components/metrics/TimeInStatusCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { DEFAULT_METRICS_RANGE, METRICS_RANGES, parseMetricsRange, type MetricsRange } from '@/lib/projects/metrics';
import { DEFAULT_METRICS_WEEKS, METRICS_WEEKS, parseMetricsWeeks, type MetricsWeeksParam } from '@/lib/projects/throughput';
import { ThroughputCard } from '@/components/metrics/ThroughputCard';

const RANGE_TITLES: Record<MetricsRange, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'Everything (up to 366 days)',
};

/**
 * `/projects/:id/metrics` (CONTRACT "Metrics"): window control in the tab bar (URL `?range=`), four stat tiles,
 * the Time-in-status card and the Agents card, then the Effort-per-step card. The query refetches every 60 s and on `activity.added` /
 * `agent.changed`.
 */
export function MetricsPage() {
  const { project } = useProjectLayout();
  const [range, setRange] = useSearchParamState('range', parseMetricsRange, { default: DEFAULT_METRICS_RANGE });
  const [weeks, setWeeks] = useSearchParamState('weeks', parseMetricsWeeks, { default: DEFAULT_METRICS_WEEKS });
  const metrics = useProjectMetrics(project.id, range, false, true, Number(weeks));

  const data = metrics.data;
  const now = data ? Date.parse(data.generatedAt) : Date.now();

  return (
    <div className="flex flex-col gap-[18px]">
      <TabBarSlot>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="Metrics window"
            options={METRICS_RANGES.map((r) => ({ id: r.id, label: r.label, tip: RANGE_TITLES[r.id] }))}
            value={range}
            onChange={setRange}
          />
          <SegmentedControl
            aria-label="Throughput weeks"
            options={METRICS_WEEKS.map((w) => ({ id: `${w}` as MetricsWeeksParam, label: `${w}w`, tip: `Throughput: last ${w} weeks` }))}
            value={weeks}
            onChange={setWeeks}
          />
        </div>
      </TabBarSlot>

      {metrics.isPending && <Loading />}
      {metrics.error && !data && <EmptyState title="Could not load metrics" description={metrics.error.message} />}
      {data && (
        <>
          <MetricsTiles totals={data.totals} throughput={data.throughput} estimates={data.estimates} />
          <ThroughputCard buckets={data.throughput.buckets} />
          <div className="flex flex-wrap items-start gap-5">
            <TimeInStatusCard projectId={project.id} range={range} data={data} />
            <AgentsCard agents={data.agents} byAgent={data.byAgent} now={now} />
          </div>
          <StepEffortCard effort={data.effort} />
          <EstimateAccuracyCard estimates={data.estimates} />
        </>
      )}
    </div>
  );
}
