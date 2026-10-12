import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Mono keycap (JetBrains Mono 11px, 18px line, radius 5px): the key hints in the command palette's footer. */
export function Keycap({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <kbd
      className={cn(
        'inline-flex min-w-5 items-center justify-center rounded-key border border-line-input px-1 font-mono text-[11px] leading-[18px] text-fg-body',
        className,
      )}
    >
      {children}
    </kbd>
  );
}
