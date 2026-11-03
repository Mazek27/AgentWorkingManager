import { useProjectAgents, useProjectMetrics } from '@/api/queries';
import { EmptyState } from '@/components/common/EmptyState';
import { Loading } from '@/components/common/Loading';
import { AgentsCard } from '@/components/metrics/AgentsCard';
import { CostCard } from '@/components/metrics/CostCard';
import { EstimateAccuracyCard } from '@/components/metrics/EstimateAccuracyCard';
import { HandoffFeedbackCard } from '@/components/metrics/HandoffFeedbackCard';
import { MetricsTiles } from '@/components/metrics/MetricsTiles';
import { StepEffortCard } from '@/components/metrics/StepEffortCard';
import { ThroughputCard } from '@/components/metrics/ThroughputCard';
import { TimeInStatusCard } from '@/components/metrics/TimeInStatusCard';
import { useProjectLayout } from '@/components/shell/ProjectLayout';
import { TabBarSlot } from '@/components/shell/TabBarSlot';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { useSearchParamState } from '@/hooks/useSearchParamState';
import { DEFAULT_METRICS_RANGE, METRICS_RANGES, type MetricsRange, parseMetricsRange } from '@/lib/projects/metrics';
import {
  DEFAULT_METRICS_WEEKS,
  METRICS_WEEKS,
  type MetricsWeeksParam,
  parseMetricsWeeks,
} from '@/lib/projects/throughput';

const RANGE_TITLES: Record<MetricsRange, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'Everything (up to 366 days)',
};

/**
 * `/projects/:id/metrics` (CONTRACT "Metrics"): window + throughput-weeks controls in the tab bar (URL `?range=`,
 * `?weeks=`, both remembered in this browser, scope `metrics`, a URL param wins), five KPI tiles, the full-width Throughput card, then two 2-column grids (one column below `lg`):
 * Time-in-status | Agents and Effort-per-step | Estimate-accuracy. The query refetches every 60 s and on `activity.added` /
 * `agent.changed`.
 */
export function MetricsPage() {
  const { project } = useProjectLayout();
  // With removed agents: actors still in the metrics history need a state after the cleanup removed them.
  const agents = useProjectAgents(project.id, true, { includeRemoved: true }).data ?? [];
  const [range, setRange] = useSearchParamState('range', parseMetricsRange, {
    default: DEFAULT_METRICS_RANGE,
    persist: 'metrics',
  });
  const [weeks, setWeeks] = useSearchParamState('weeks', parseMetricsWeeks, {
    default: DEFAULT_METRICS_WEEKS,
    persist: 'metrics',
  });
  const metrics = useProjectMetrics(project.id, range, false, true, Number(weeks));

  const data = metrics.data;
  const now = data ? Date.parse(data.generatedAt) : Date.now();

  return (
    <div className="flex flex-col gap-5">
      <TabBarSlot placement="inline-wide">
        <div className="flex flex-wrap items-center justify-end gap-2">
          <SegmentedControl
            aria-label="Metrics window"
            triggerClassName="py-1 leading-[19px]"
            options={METRICS_RANGES.map((r) => ({ id: r.id, label: r.label, tip: RANGE_TITLES[r.id] }))}
            value={range}
            onChange={setRange}
          />
          <SegmentedControl
            aria-label="Throughput weeks"
            triggerClassName="py-1 leading-[19px]"
            options={METRICS_WEEKS.map((w) => ({
              id: `${w}` as MetricsWeeksParam,
              label: `${w}w`,
              tip: `Throughput: last ${w} weeks`,
            }))}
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
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            <TimeInStatusCard projectId={project.id} data={data} />
            <AgentsCard agents={data.agents} projectAgents={agents} byAgent={data.byAgent} now={now} />
          </div>
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            <StepEffortCard effort={data.effort} />
            <EstimateAccuracyCard estimates={data.estimates} projectId={project.id} />
          </div>
          {data.effort.cost && <CostCard effort={data.effort} projectId={project.id} />}
          <HandoffFeedbackCard stats={data.handoffFeedback} />
        </>
      )}
    </div>
  );
}
