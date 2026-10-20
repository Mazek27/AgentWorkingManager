import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Compact metrics list row (`<li>`): `rowKey` (mono, muted, optional) · `title` (truncates, takes the free space) ·
 * `children` = the right-hand cells (bars, chips, numbers). `dimmed` fades the row (deleted tasks).
 */
export function MetricsRow({
  lead,
  rowKey,
  title,
  dimmed = false,
  className,
  children,
}: {
  /** Raw cell before the key (e.g. an agent state cell). */
  lead?: ReactNode;
  rowKey?: ReactNode;
  title: ReactNode;
  dimmed?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <li
      className={cn(
        'flex min-w-0 items-center gap-2.5 border-b border-line py-[9px] text-[13px] last:border-b-0',
        dimmed && 'opacity-60',
        className,
      )}
    >
      {lead}
      {rowKey != null && <span className="shrink-0 font-mono text-[11px] text-muted">{rowKey}</span>}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {children}
    </li>
  );
}
