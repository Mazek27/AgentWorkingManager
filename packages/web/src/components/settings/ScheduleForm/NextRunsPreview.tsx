import { formatRunTime } from '@/lib/projects/schedules';

/** "Next runs" list of the schedule form: the wall-clock times in the schedule's zone (or why there are none). */
export function NextRunsPreview({ runs, timeZone, enabled }: { runs: Date[]; timeZone: string; enabled: boolean }) {
  return (
    <div role="group" aria-label="Next runs" className="rounded-board border border-divider bg-bg px-3 py-2 text-sm">
      <p className="text-xs font-semibold text-muted">
        Next runs{timeZone.trim() ? ` (${timeZone.trim()})` : ''}
        {!enabled && ' once enabled'}
      </p>
      {runs.length === 0 ? (
        <p className="text-muted">No runs to show.</p>
      ) : (
        <ol className="mt-1 space-y-0.5 font-mono text-[13px]">
          {runs.map((r) => (
            <li key={r.toISOString()}>
              <time dateTime={r.toISOString()}>{formatRunTime(r, timeZone.trim())}</time>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
