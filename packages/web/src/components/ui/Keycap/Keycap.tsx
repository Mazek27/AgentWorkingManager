import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type KeycapSize = 'sm' | 'md';

/**
 * `sm`: JetBrains Mono 11px, 18px line, radius 5px (Inbox option buttons, shortcut footers). `md`: the cheat-sheet
 * key of ShortcutHelp (12px, `bg-bg`, text colour inherited).
 */
const SIZES: Record<KeycapSize, string> = {
  sm: 'inline-flex min-w-5 items-center justify-center rounded-key border px-1 font-mono text-[11px] leading-[18px]',
  md: 'inline-block min-w-6 rounded-key border border-line-input bg-bg px-1.5 py-0.5 text-center font-mono text-xs',
};

/**
 * Mono keycap (`1`, `2` on Inbox option buttons, `j` / `k` in shortcut footers, the `?` sheet with `size="md"`).
 * `selected` = the keycap of the picked option (purple text, `purple-option` border).
 */
export function Keycap({
  selected = false,
  size = 'sm',
  className,
  children,
}: {
  selected?: boolean;
  size?: KeycapSize;
  className?: string;
  children: ReactNode;
}) {
  const tone = size === 'md' ? '' : selected ? 'border-purple-option text-purple-text' : 'border-line-input text-fg-body';
  return <kbd className={cn(SIZES[size], tone, size === 'md' && selected && 'border-purple-option text-purple-text', className)}>{children}</kbd>;
}
