import type { ThroughputWeek } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { CreatedVsCompletedChart } from '@/components/metrics/CreatedVsCompletedChart';
import { throughputIsEmpty } from '@/lib/projects/throughput';

/** Overview "Throughput (8 weeks)" card: compact created-vs-completed chart over all projects plus the totals. */
export function ThroughputCard({ buckets }: { buckets: ThroughputWeek[] }) {
  const created = buckets.reduce((n, b) => n + b.created, 0);
  const completed = buckets.reduce((n, b) => n + b.completed, 0);
  return (
    <SectionCard title="Throughput (8 weeks)" headingId="overview-throughput" padding="md" className="min-w-0 gap-2.5">
      {throughputIsEmpty(buckets) ? (
        <p className="text-[13px] text-muted">No tasks created or completed in 8 weeks</p>
      ) : (
        <>
          <CreatedVsCompletedChart buckets={buckets} compact />
          <p className="text-[13px] text-muted">
            {created} created, {completed} completed
          </p>
        </>
      )}
    </SectionCard>
  );
}
