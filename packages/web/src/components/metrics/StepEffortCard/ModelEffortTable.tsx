import type { ModelEffort } from '@awm/shared';
import { formatDuration, formatTokens, modelLabel } from '@/lib/tasks/effort';
import { cn } from '@/lib/utils';

const TH = 'py-2 px-2 text-left font-semibold border-b border-line';

/**
 * Effort per model: Model · Count · Avg time · Input · Output · Cache read (token sums over the entries with token
 * counts) · Total time (server order: most output first, unknown last).
 */
export function ModelEffortTable({ rows }: { rows: readonly ModelEffort[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] border-collapse text-[13px]">
        <caption className="pb-1 text-left text-[13px] font-semibold">Per model</caption>
        <thead>
          <tr className="text-muted">
            <th className={`${TH} pl-0`}>Model</th>
            <th className={TH}>Count</th>
            <th className={TH}>Avg time</th>
            <th className={TH}>Input</th>
            <th className={TH}>Output</th>
            <th className={TH}>Cache read</th>
            <th className={`${TH} pr-0`}>Total</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const cell = cn('px-2 py-2.5 tabular-nums', i < rows.length - 1 && 'border-b border-divider');
            const tokens = (n: number) => (r.withTokens === 0 ? '-' : formatTokens(n));
            return (
              <tr key={r.model ?? 'unknown'}>
                <td className={cn(cell, 'max-w-64 truncate pl-0', r.model === null ? 'text-muted' : 'font-semibold')}>{modelLabel(r.model)}</td>
                <td className={cell}>{r.count}</td>
                <td className={cell}>{formatDuration(r.avgSeconds)}</td>
                <td className={cell}>{tokens(r.inputTokens)}</td>
                <td className={cell}>{tokens(r.outputTokens)}</td>
                <td className={cell}>{tokens(r.cacheReadTokens)}</td>
                <td className={cn(cell, 'pr-0')}>{formatDuration(r.totalSeconds)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
