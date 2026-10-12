import { ESTIMATE_RATIO_BUCKETS, formatMinutes, type ProjectMetrics } from '@awm/shared';
import { SectionCard } from '@/components/common/SectionCard';
import { EstimateTable } from './EstimateTable';
import { BUCKET_COLORS, RatioBar } from './RatioBar';

/**
 * "Estimate accuracy" card (CONTRACT "Estimates and actual time"): the actual / estimate ratio of the tasks completed in
 * the window, as a bucket bar for all of them and per template / per completing agent (count, median ratio, buckets).
 */
export function EstimateAccuracyCard({ estimates }: { estimates: ProjectMetrics['estimates'] }) {
  const { total } = estimates;
  return (
    <SectionCard
      title="Estimate accuracy"
      headingId="metrics-estimates"
      padding="md"
      className="min-w-0 gap-2.5"
      intro="Actual time / estimate of the tasks completed in this window that had an estimate (1× = on target)."
    >
      {total.count === 0 ? (
        <p className="text-[13px] text-muted">No estimated tasks completed in this window</p>
      ) : (
        <>
          <p className="text-[13px]" data-testid="estimate-total">
            <span className="font-semibold">{total.count}</span> tasks · median{' '}
            <span className="font-semibold tabular-nums">{total.medianRatio}×</span> · estimated {formatMinutes(total.estimateMinutes)}, actual{' '}
            {formatMinutes(total.actualMinutes)}
          </p>
          <RatioBar buckets={total.buckets} size="lg" />
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
            {ESTIMATE_RATIO_BUCKETS.map((b, i) => (
              <li key={b.key} className="inline-flex items-center gap-1.5">
                <span className={`size-2 rounded-full ${BUCKET_COLORS[i]}`} aria-hidden />
                {b.label} <span className="tabular-nums text-fg-body">{total.buckets[i]}</span>
              </li>
            ))}
          </ul>
          <EstimateTable caption="Per template" nameHeader="Template" rows={estimates.templates} />
          <EstimateTable caption="Per agent" nameHeader="Agent" rows={estimates.agents} />
        </>
      )}
    </SectionCard>
  );
}
