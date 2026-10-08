import type { ReactNode } from 'react';
import { segTab, segTrack } from '../../lib/ui';

export type SegmentedOption<T extends string> = {
  id: T;
  /** Counts are part of the label: `Open · 3`, `All 8`. */
  label: ReactNode;
  /** Tooltip (e.g. the hotkey). */
  title?: string;
};

/**
 * Segmented control (`role="tablist"`; the active tab has `aria-selected="true"`): Inbox Open / Answered, Agents
 * state filter, List status tabs, Timeline / Metrics range.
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
  return (
    <div className={`${segTrack} ${className}`} role="tablist" aria-label={ariaLabel}>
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
