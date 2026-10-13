import type { ThroughputWeek } from '@awm/shared';
import { throughputIsEmpty } from '@/lib/projects/throughput';
import { SectionCard } from '@/components/common/SectionCard';
import { CreatedVsCompletedChart } from '@/components/metrics/CreatedVsCompletedChart';
import { VelocityChart } from '@/components/metrics/VelocityChart';

/**
 * "Throughput" card of the Metrics tab: weekly velocity (completed bars + 4-week average) and created vs completed
 * side by side (stacked on narrow screens). Empty state when no week has any created or completed task.
 */
export function ThroughputCard({ buckets }: { buckets: ThroughputWeek[] }) {
  const empty = throughputIsEmpty(buckets);
  return (
    <SectionCard
      title="Throughput"
      headingId="metrics-throughput"
      padding="md"
      className="min-w-0 gap-3.5"
      intro={`Per ISO week (Monday, UTC), last ${buckets.length} ${buckets.length === 1 ? 'week' : 'weeks'}.`}
    >
      {empty ? (
        <p className="text-[13px] text-muted">No tasks created or completed in these weeks.</p>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <VelocityChart buckets={buckets} />
          <CreatedVsCompletedChart buckets={buckets} />
        </div>
      )}
    </SectionCard>
  );
}
