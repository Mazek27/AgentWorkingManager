import type { EstimateErrorGroup } from '@awm/shared';
import { cn } from '@/lib/utils';
import { RatioBar } from './RatioBar';

const TH = 'py-2 px-2 text-left font-semibold border-b border-line';

/** One group table: name · Count · Median · distribution (server order); the null-key row (UI / no template) is muted. */
export function EstimateTable({
  caption,
  nameHeader,
  rows,
}: {
  caption: string;
  nameHeader: string;
  rows: readonly EstimateErrorGroup[];
}) {
  if (rows.length === 0) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[420px] border-collapse text-[13px]">
        <caption className="pb-1 text-left text-[13px] font-semibold">{caption}</caption>
        <thead>
          <tr className="text-muted">
            <th className={`${TH} pl-0`}>{nameHeader}</th>
            <th className={TH}>Count</th>
            <th className={TH}>Median</th>
            <th className={`${TH} w-1/2 pr-0`}>Actual / estimate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const cell = cn('px-2 py-2.5 tabular-nums', i < rows.length - 1 && 'border-b border-divider');
            return (
              <tr key={r.key ?? `none-${i}`}>
                <td className={cn(cell, 'max-w-64 truncate pl-0', r.key === null ? 'text-muted' : 'font-semibold')}>
                  {r.name}
                </td>
                <td className={cell}>{r.count}</td>
                <td className={cell}>{r.medianRatio}×</td>
                <td className={cn(cell, 'pr-0')}>
                  <RatioBar buckets={r.buckets} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
