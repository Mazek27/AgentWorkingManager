import { ESTIMATE_RATIO_BUCKETS } from '@awm/shared';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

/** Bucket colours in ESTIMATE_RATIO_BUCKETS order: far under, under, on target, over, far over. */
export const BUCKET_COLORS = ['bg-purple', 'bg-accent', 'bg-green', 'bg-amber', 'bg-red'] as const;

/** A stacked bar of the ratio bucket counts (segment width = share of the tasks). */
export function RatioBar({ buckets, size = 'md' }: { buckets: readonly number[]; size?: 'md' | 'lg' }) {
  const total = buckets.reduce((a, b) => a + b, 0);
  return (
    <div
      className={cn('flex w-full overflow-hidden rounded-full bg-chip', size === 'lg' ? 'h-3.5' : 'h-2.5')}
      role="img"
      aria-label={barLabel(buckets)}
    >
      {total > 0 &&
        buckets.map((n, i) =>
          n === 0 ? null : (
            <Tip key={ESTIMATE_RATIO_BUCKETS[i]!.key} content={`${ESTIMATE_RATIO_BUCKETS[i]!.label}: ${n}`}>
              <span
                className={cn('h-full', BUCKET_COLORS[i])}
                style={{ width: `${(n / total) * 100}%` }}
                data-bucket={ESTIMATE_RATIO_BUCKETS[i]!.key}
              />
            </Tip>
          ),
        )}
    </div>
  );
}

/** `< 0.5×: 1, 0.8–1.25×: 2` (non-empty buckets). */
export const barLabel = (buckets: readonly number[]): string =>
  ESTIMATE_RATIO_BUCKETS.flatMap((b, i) => (buckets[i] ? [`${b.label}: ${buckets[i]}`] : [])).join(', ') || 'No tasks';
