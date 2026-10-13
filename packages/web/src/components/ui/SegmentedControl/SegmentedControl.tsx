import type { ReactNode } from 'react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/Tabs';
import { Tip } from '@/components/ui/Tooltip';

export type SegmentedOption<T extends string> = {
  id: T;
  /** Counts are part of the label: `Open · 3`, `All 8`. */
  label: ReactNode;
  /** Tooltip. */
  tip?: string;
};

/**
 * Segmented control on Radix Tabs (no panels; `activationMode="automatic"`): Inbox Open / Answered, Agents state
 * filter, List status tabs, Timeline / Metrics range. `role="tablist"`; the active tab has `aria-selected="true"`.
 * Radix owns the roving focus (arrow keys, Home / End select and focus the neighbour).
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  'aria-label': ariaLabel,
  className,
  triggerClassName,
}: {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (id: T) => void;
  'aria-label': string;
  className?: string;
  /** Extra class of every trigger (e.g. `flex-1` to stretch a full-width control). */
  triggerClassName?: string;
}) {
  return (
    <Tabs value={value} onValueChange={(v) => onChange(v as T)} activationMode="automatic" asChild>
      <TabsList variant="segmented" aria-label={ariaLabel} className={className}>
        {options.map((o) => (
          <Tip key={o.id} content={o.tip}>
            <TabsTrigger variant="segmented" value={o.id} active={o.id === value} className={triggerClassName}>
              {o.label}
            </TabsTrigger>
          </Tip>
        ))}
      </TabsList>
    </Tabs>
  );
}
