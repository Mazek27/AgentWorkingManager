import { STATUS_ORDER, STATUS_STYLE, statusLabel } from '@/lib/status';

/** Legend of the metrics palette: 10px squares (radius 3px) with the status labels. */
export function StatusLegend() {
  return (
    <span className="flex flex-wrap gap-3.5 text-[13px] text-fg-body">
      {STATUS_ORDER.map((s) => (
        <span key={s} className="flex items-center gap-1.5">
          <span className={`inline-block size-2.5 rounded-[3px] ${STATUS_STYLE[s].bar.metrics}`} />
          {statusLabel(s)}
        </span>
      ))}
    </span>
  );
}
