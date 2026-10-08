import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { PROJECTS_SHORTCUTS, type FooterShortcut } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { Keycap } from '@/components/ui/Keycap';

export type ShortcutsFooterVariant = 'keycaps' | 'text';

/**
 * Muted 12px line of shortcut + label pairs under a page's content (spec 3.2 shortcut footer). `keycaps`: keys as
 * `Keycap`s separated by `/` (Projects, List); `text`: keys as bold text (`j / k next, previous`, Inbox). Extra
 * entries (List's "Drag a row to reorder") go in `children` as `<li>`s.
 */
export function ShortcutsFooter({
  shortcuts = PROJECTS_SHORTCUTS,
  variant = 'keycaps',
  className,
  children,
}: {
  /** Defaults to the Projects list until WCR-10 passes it explicitly. */
  shortcuts?: ReadonlyArray<FooterShortcut>;
  variant?: ShortcutsFooterVariant;
  className?: string;
  children?: ReactNode;
}) {
  if (variant === 'text') {
    return (
      <ul className={cn('flex flex-wrap gap-4 text-xs text-muted', className)} aria-label="Keyboard shortcuts">
        {shortcuts.map((s) => (
          <li key={s.label}>
            <strong className="font-semibold text-fg">{s.keys.join(' / ')}</strong> {s.label}
          </li>
        ))}
        {children}
      </ul>
    );
  }
  return (
    <ul className={cn('flex flex-wrap gap-x-[18px] gap-y-2 text-xs text-muted', className)} aria-label="Keyboard shortcuts">
      {shortcuts.map((s) => (
        <li key={s.label} className="inline-flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-fg">
            {s.keys.map((k, i) => (
              <Fragment key={k}>
                {i > 0 && <span className="text-muted">/</span>}
                <Keycap>{k}</Keycap>
              </Fragment>
            ))}
          </span>
          {s.label}
        </li>
      ))}
      {children}
    </ul>
  );
}
