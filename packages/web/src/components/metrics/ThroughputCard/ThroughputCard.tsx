import type { ThroughputWeek } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { VelocityChart } from '@/components/metrics/VelocityChart';
import { throughputIsEmpty } from '@/lib/projects/throughput';

/** "Throughput" card of the Metrics tab: one green bar chart of tasks completed per ISO week. Empty state when nothing was completed or created. */
export function ThroughputCard({ buckets }: { buckets: ThroughputWeek[] }) {
  const empty = throughputIsEmpty(buckets);
  return (
    <SectionCard title="Throughput" headingId="metrics-throughput" padding="sm" className="min-w-0 gap-2">
      {empty ? (
        <p className="text-[13px] text-muted">No tasks created or completed in these weeks.</p>
      ) : (
        <VelocityChart buckets={buckets} plain />
      )}
    </SectionCard>
  );
}
