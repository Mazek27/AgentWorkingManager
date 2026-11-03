import { Skeleton } from '@/components/ui/Skeleton';
import { cn } from '@/lib/utils';

const TITLE_WIDTHS = ['62%', '48%', '71%', '55%', '66%'];

/**
 * Loading placeholder for a list or a stack of cards: `rows` rows of an avatar dot, a title line and a short meta
 * line, sharing one sweep. Announces "Loading" to assistive tech (the skeletons themselves are hidden).
 */
export function RowsSkeleton({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label="Loading" className={cn('flex flex-col gap-3 py-3', className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton circle height={18} />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton height={13} width={TITLE_WIDTHS[i % TITLE_WIDTHS.length]} />
            <Skeleton height={10} width="34%" />
          </div>
        </div>
      ))}
    </div>
  );
}
