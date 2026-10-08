import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type IconName = 'chevron-down' | 'check' | 'bell' | 'bell-off' | 'menu' | 'close';

/** 24x24 stroke paths (bell / menu / close copied from NotificationSettings and MobileTopBar). */
const PATHS: Record<IconName, ReactNode> = {
  'chevron-down': <path d="M6 9l6 6 6-6" />,
  check: <path d="M5 12l5 5L20 7" />,
  bell: (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </>
  ),
  'bell-off': (
    <>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="M3 3l18 18" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
};

/** Inline SVG glyph (D-4: no icon library). Decorative (`aria-hidden`); size and colour via `className` (default `size-4`). */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn('size-4', className)} fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
