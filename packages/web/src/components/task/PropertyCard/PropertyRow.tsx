import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** One property: label on the left, value on the right, hairline underneath (none after the last row). */
export function PropertyRow({
  label,
  children,
  align = 'center',
}: {
  label: ReactNode;
  children: ReactNode;
  align?: 'center' | 'start';
}) {
  return (
    <div
      className={cn(
        'flex justify-between gap-3 border-b border-divider py-2.5 text-sm last:border-b-0',
        align === 'start' ? 'items-start' : 'items-center',
      )}
    >
      {label}
      {children}
    </div>
  );
}
