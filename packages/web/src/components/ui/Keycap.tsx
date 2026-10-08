import type { ReactNode } from 'react';

/**
 * Mono keycap (`1`, `2` on Inbox option buttons, `j` / `k` in shortcut footers): JetBrains Mono 11px, radius 5px.
 * `selected` = the keycap of the picked option (purple text, `purple-option` border).
 */
export function Keycap({ selected = false, className = '', children }: { selected?: boolean; className?: string; children: ReactNode }) {
  return (
    <kbd
      className={`inline-flex min-w-5 items-center justify-center rounded-key border px-1 font-mono text-[11px] leading-[18px] ${
        selected ? 'border-purple-option text-purple-text' : 'border-line-input text-fg-body'
      } ${className}`}
    >
      {children}
    </kbd>
  );
}
