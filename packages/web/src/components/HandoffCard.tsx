import type { TaskSummary } from '@awm/shared';
import { useTick } from '../hooks/useTick';
import { timeAgo } from '../lib/format';
import { card } from '../lib/ui';

const heading = 'mb-1 text-xs font-medium text-slate-600 dark:text-zinc-400';

/** Read-only rendering of a task's handoff summary (what changed, files touched, what remains). */
export function HandoffCard({ summary }: { summary: TaskSummary }) {
  const now = useTick(30_000);
  const remaining = summary.remaining.trim();
  return (
    <div className={`${card} space-y-3 p-3 text-sm`}>
      <div>
        <h3 className={heading}>Changed</h3>
        <p className="whitespace-pre-wrap break-words">{summary.changed}</p>
      </div>
      {summary.files.length > 0 && (
        <div>
          <h3 className={heading}>Files ({summary.files.length})</h3>
          <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-xs text-slate-700 dark:text-zinc-300">
            {summary.files.map((f) => (
              <li key={f} className="break-all">
                {f}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div>
        <h3 className={heading}>Remaining</h3>
        {remaining ? (
          <p className="whitespace-pre-wrap break-words rounded-md bg-amber-50 px-2 py-1 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            {remaining}
          </p>
        ) : (
          <p className="text-slate-500 dark:text-zinc-400">nothing</p>
        )}
      </div>
      <p className="text-xs text-slate-500 dark:text-zinc-400">
        by {summary.agentName ?? 'you (UI)'} · {timeAgo(summary.createdAt, now)}
      </p>
    </div>
  );
}
