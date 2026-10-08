import { Fragment } from 'react';
import { Keycap } from '@/components/ui/Keycap';

export interface FooterShortcut {
  /** Keys shown as keycaps, joined by ` / ` (`['j', 'k']` -> `j / k`). */
  keys: ReadonlyArray<string>;
  /** What the keys do (`select`, `open`, `new project`). */
  label: string;
}

/** The Projects page shortcuts: `j / k select · Enter open · n new project`. */
export const PROJECTS_SHORTCUTS: ReadonlyArray<FooterShortcut> = [
  { keys: ['j', 'k'], label: 'select' },
  { keys: ['Enter'], label: 'open' },
  { keys: ['n'], label: 'new project' },
];

/** Muted 12px line of keycap + label pairs under a page's content (spec 3.2 shortcut footer). */
export function ShortcutsFooter({
  shortcuts = PROJECTS_SHORTCUTS,
  className = '',
}: {
  shortcuts?: ReadonlyArray<FooterShortcut>;
  className?: string;
}) {
  return (
    <div className={`flex flex-wrap gap-x-[18px] gap-y-2 text-xs text-muted ${className}`} aria-label="Keyboard shortcuts">
      {shortcuts.map((s) => (
        <span key={s.label} className="inline-flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-fg">
            {s.keys.map((k, i) => (
              <Fragment key={k}>
                {i > 0 && <span className="text-muted">/</span>}
                <Keycap>{k}</Keycap>
              </Fragment>
            ))}
          </span>
          {s.label}
        </span>
      ))}
    </div>
  );
}
