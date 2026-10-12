import type { StepEffort } from '@awm/shared';
import { avgTokensText, formatDuration } from '@/lib/tasks/effort';
import { cn } from '@/lib/utils';

const TH = 'py-2 px-2 text-left font-semibold border-b border-line';

export interface EffortRow extends Omit<StepEffort, 'title'> {
  key: string;
  label: string;
  /** Drawn muted (the UI pseudo agent). */
  muted?: boolean;
}

/** One effort table: name · Count · Avg time · Avg in · Avg out · Total (server order). */
export function EffortTable({ caption, nameHeader, rows }: { caption: string; nameHeader: string; rows: readonly EffortRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[460px] border-collapse text-[13px]">
        <caption className="pb-1 text-left text-[13px] font-semibold">{caption}</caption>
        <thead>
          <tr className="text-muted">
            <th className={`${TH} pl-0`}>{nameHeader}</th>
            <th className={TH}>Count</th>
            <th className={TH}>Avg time</th>
            <th className={TH}>Avg in</th>
            <th className={TH}>Avg out</th>
            <th className={`${TH} pr-0`}>Total</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const cell = cn('px-2 py-2.5 tabular-nums', i < rows.length - 1 && 'border-b border-divider');
            return (
              <tr key={r.key}>
                <td className={cn(cell, 'max-w-64 truncate pl-0', r.muted ? 'text-muted' : 'font-semibold')}>{r.label}</td>
                <td className={cell}>{r.count}</td>
                <td className={cell}>{formatDuration(r.avgSeconds)}</td>
                <td className={cell}>{avgTokensText(r.avgInputTokens)}</td>
                <td className={cell}>{avgTokensText(r.avgOutputTokens)}</td>
                <td className={cn(cell, 'pr-0')}>{formatDuration(r.totalSeconds)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
