import type { ThroughputWeek } from '@awm/shared';
import { cardVariants } from '@/components/ui/Card';
import { CreatedVsCompletedChart } from '@/components/metrics/CreatedVsCompletedChart';
import { throughputIsEmpty } from '@/lib/projects/throughput';

/**
 * Overview "Throughput" card: title and caption over the compact created-vs-completed chart (weekly buckets: the API
 * has no daily data) at its native 560px width, the latest bucket's completed count as the big number at the right.
 */
export function ThroughputCard({ buckets }: { buckets: ThroughputWeek[] }) {
  const empty = throughputIsEmpty(buckets);
  const doneThisWeek = buckets.at(-1)?.completed ?? 0;
  return (
    <section
      aria-labelledby="overview-throughput"
      className={cardVariants({ className: 'flex min-w-0 flex-wrap items-end justify-between gap-6 px-5 py-3.5' })}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex items-baseline gap-2.5">
          <h2 id="overview-throughput" className="text-base font-semibold">
            Throughput
          </h2>
          <span className="text-xs text-muted">Tasks created and completed per week, last 8 weeks</span>
        </div>
        {empty ? (
          <p className="text-[13px] text-muted">No tasks created or completed in 8 weeks</p>
        ) : (
          // Native size (560px viewBox): stretched to the card width the SVG grows ~200px tall with ~17px tick text.
          <div className="w-full max-w-[560px]">
            <CreatedVsCompletedChart buckets={buckets} compact />
          </div>
        )}
      </div>
      {!empty && (
        <div className="flex items-baseline gap-2 pb-5">
          <b className="text-[28px] tabular-nums">{doneThisWeek}</b>
          <span className="text-xs text-muted">done this week</span>
        </div>
      )}
    </section>
  );
}
