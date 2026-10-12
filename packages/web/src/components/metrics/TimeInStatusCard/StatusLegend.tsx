import { STATUS_ORDER, STATUS_STYLE, statusLabel } from '@/lib/tasks/status';
import { cn } from '@/lib/utils';

/** Legend of the metrics palette (`STATUS_STYLE[s].bar.metrics`): 10px squares (radius 3px) with the status labels. */
export function StatusLegend({ className }: { className?: string }) {
  return (
    <span className={cn('flex flex-wrap gap-3.5 text-[13px] text-fg-body', className)}>
      {STATUS_ORDER.map((s) => (
        <span key={s} className="flex items-center gap-1.5">
          <span className={cn('inline-block size-2.5 rounded-[3px]', STATUS_STYLE[s].bar.metrics)} />
          {statusLabel(s)}
        </span>
      ))}
    </span>
  );
}
