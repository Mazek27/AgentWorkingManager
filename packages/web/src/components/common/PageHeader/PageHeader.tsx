import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Page title (24px / 700, `-0.01em`): Projects, Overview, Agents, Inbox list header, ProjectHeader. */
export const pageTitleClass = 'text-2xl font-bold tracking-[-0.01em]';

/**
 * Header of a top-level page: `h1` + optional muted subtitle; `actions` sit on the right (wrapping under the title
 * on narrow screens), aligned to the title block's centre (`align="end"`: its bottom, Agents' filter).
 */
export function PageHeader({
  title,
  subtitle,
  actions,
  align = 'center',
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  align?: 'center' | 'end';
  className?: string;
}) {
  const heading = (
    <>
      <h1 className={pageTitleClass}>{title}</h1>
      {subtitle !== undefined && subtitle !== null && subtitle !== false && <p className="text-muted">{subtitle}</p>}
    </>
  );
  if (!actions) return <header className={cn('flex flex-col gap-0.5', className)}>{heading}</header>;
  return (
    <header
      className={cn('flex flex-wrap justify-between gap-4', align === 'end' ? 'items-end' : 'items-center', className)}
    >
      <div className="flex min-w-0 flex-col gap-0.5">{heading}</div>
      {actions}
    </header>
  );
}
