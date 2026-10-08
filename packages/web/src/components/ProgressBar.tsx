/**
 * Subtask progress: 6px track (`line`), accent fill, `done / total` label to the right. Width comes from the
 * parent (`className`, e.g. `w-[140px]`); the bar itself fills it.
 */
export function ProgressBar({ done, total, className = '' }: { done: number; total: number; className?: string }) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <div
        className="h-1.5 w-full min-w-16 overflow-hidden rounded-[3px] bg-line"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
      >
        <div className="h-full rounded-[3px] bg-accent transition-all" style={{ width: `${pct}%` }} />
      </div>
      <span className="whitespace-nowrap text-xs tabular-nums text-muted">
        {done} / {total}
      </span>
    </div>
  );
}
