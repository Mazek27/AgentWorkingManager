import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * In-card header row (Overview, List activity aside, Agents): `padding 12px 16px`, hairline below, title 13px bold,
 * an optional muted mono count next to it and an optional `action` pushed to the right.
 */
export function CardHeader({
  title,
  count,
  action,
  as: Heading = 'h3',
  id,
  className,
}: {
  title: ReactNode;
  count?: ReactNode;
  action?: ReactNode;
  as?: 'h2' | 'h3' | 'h4';
  id?: string;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-2 border-b border-divider px-4 py-3', className)}>
      <Heading id={id} className="text-[13px] font-bold">
        {title}
      </Heading>
      {count != null && <span className="font-mono text-[11px] text-muted">{count}</span>}
      {action != null && <div className="ml-auto flex items-center gap-2">{action}</div>}
    </div>
  );
}
