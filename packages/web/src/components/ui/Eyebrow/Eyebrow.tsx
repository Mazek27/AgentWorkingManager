import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** 12px / 600 / uppercase / 0.05em / muted (`lib/ui.ts` `eyebrow`). */
export const eyebrowClass = 'text-xs font-semibold uppercase tracking-[0.05em] text-muted';

/** Eyebrow / table header text: 12px, 600, uppercase, 0.05em, muted. */
export function Eyebrow({
  as: Tag = 'p',
  className,
  children,
}: {
  as?: 'p' | 'span' | 'h2' | 'h3' | 'th' | 'div';
  className?: string;
  children: ReactNode;
}) {
  return <Tag className={cn(eyebrowClass, className)}>{children}</Tag>;
}
