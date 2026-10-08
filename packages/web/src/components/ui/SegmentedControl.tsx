import type { KeyboardEvent, ReactNode } from 'react';
import { segTab, segTrack } from '../../lib/ui';

export type SegmentedOption<T extends string> = {
  id: T;
  /** Counts are part of the label: `Open · 3`, `All 8`. */
  label: ReactNode;
  /** Tooltip (e.g. the hotkey). */
  title?: string;
};

/**
 * Index of the tab an arrow / Home / End key moves to from `index` among `count` tabs (wrapping), or null for
 * any other key. Pure, so the roving-focus rule is testable without a DOM.
 */
export function segmentedNextIndex(index: number, count: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (index + 1) % count;
    case 'ArrowLeft':
    case 'ArrowUp':
      return (index - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/**
 * Segmented control (`role="tablist"`; the active tab has `aria-selected="true"`): Inbox Open / Answered, Agents
 * state filter, List status tabs, Timeline / Metrics range. Roving tabIndex: only the active tab is in the tab
 * order; arrow keys (and Home / End) select and focus the neighbour (automatic activation).
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  'aria-label': ariaLabel,
  className = '',
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (id: T) => void;
  'aria-label': string;
  className?: string;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = segmentedNextIndex(
      options.findIndex((o) => o.id === value),
      options.length,
      e.key,
    );
    if (next === null) return;
    e.preventDefault();
    const option = options[next]!;
    if (option.id !== value) onChange(option.id);
    (e.currentTarget.children[next] as HTMLElement | undefined)?.focus();
  };
  return (
    <div className={`${segTrack} ${className}`} role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            title={o.title}
            className={segTab(active)}
            onClick={() => onChange(o.id)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
