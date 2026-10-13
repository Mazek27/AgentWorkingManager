import type { ReactNode } from 'react';
import { Tip } from '@/components/ui/Tooltip';
import { cn } from '@/lib/utils';

const TH = 'py-2 px-2 text-left font-semibold border-b border-line';

export interface MetricsColumn<R> {
  header: string;
  /** Tooltip of the column header. */
  headerTip?: string;
  cell: (row: R) => ReactNode;
  /** Extra classes of this column's cells. */
  className?: string | ((row: R) => string | false | null | undefined);
  /** Tooltip of the cell (none when it returns undefined). */
  tip?: (row: R) => string | undefined;
}

/**
 * The compact metrics table of the Metrics page cards: an optional caption, muted headers, tabular numbers and a
 * divider between rows; the first column hugs the left edge and the last one the right.
 */
export function MetricsTable<R>({
  caption,
  columns,
  rows,
  rowKey,
  className,
}: {
  caption?: string;
  columns: readonly MetricsColumn<R>[];
  rows: readonly R[];
  rowKey: (row: R) => string;
  /** Classes of the `<table>` (its min width, e.g. `min-w-[460px]`). */
  className?: string;
}) {
  const edge = (c: number) => (c === 0 ? 'pl-0' : c === columns.length - 1 ? 'pr-0' : '');
  return (
    <div className="overflow-x-auto">
      <table className={cn('w-full border-collapse text-[13px]', className)}>
        {caption && <caption className="pb-1 text-left text-[13px] font-semibold">{caption}</caption>}
        <thead>
          <tr className="text-muted">
            {columns.map((col, c) => (
              <th key={col.header} className={cn(TH, edge(c))}>
                {col.headerTip ? (
                  <Tip content={col.headerTip}>
                    <span>{col.header}</span>
                  </Tip>
                ) : (
                  col.header
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => {
            const base = cn('px-2 py-2.5 tabular-nums', i < rows.length - 1 && 'border-b border-divider');
            return (
              <tr key={rowKey(row)}>
                {columns.map((col, c) => {
                  const extra = typeof col.className === 'function' ? col.className(row) : col.className;
                  const td = (
                    <td key={col.header} className={cn(base, edge(c), extra)}>
                      {col.cell(row)}
                    </td>
                  );
                  return col.tip ? (
                    <Tip key={col.header} content={col.tip(row)}>
                      {td}
                    </Tip>
                  ) : (
                    td
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
