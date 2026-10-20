import { Tabs as TabsPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

export type TabsVariant = 'segmented' | 'underline';

const LIST: Record<TabsVariant, string> = {
  /** `segTrack`: `background surface-muted; padding 3px; radius 8px; gap 4px`. */
  segmented: 'inline-flex flex-wrap gap-1 rounded-ctl bg-surface-muted p-[3px]',
  /** ProjectTabs list: overlaps the bar border by 1px so the active underline sits on it. */
  underline: '-mb-px flex max-w-full gap-5 overflow-x-auto overflow-y-hidden',
};

const TRIGGER: Record<TabsVariant, { base: string; on: string; off: string; aria: string }> = {
  /** `segTab(active)`: `padding 5px 12px; radius 6px`; active = white, weight 600, `shadow-sm`. */
  segmented: {
    base: 'rounded-seg border-0 px-3 py-[5px] text-[13px] leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
    on: 'bg-surface font-semibold text-fg shadow-sm',
    off: 'text-fg-body hover:text-fg',
    aria: 'text-fg-body hover:text-fg aria-selected:bg-surface aria-selected:font-semibold aria-selected:text-fg aria-selected:shadow-sm',
  },
  /** ProjectTabs `tabClass(active)`: 2px underline, ink when active. */
  underline: {
    base: 'whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
    on: 'border-fg font-semibold text-fg',
    off: 'border-transparent text-muted hover:text-fg',
    aria: 'border-transparent text-muted hover:text-fg aria-selected:border-fg aria-selected:font-semibold aria-selected:text-fg',
  },
};

export function tabsListVariants(opts: { variant?: TabsVariant; className?: string } = {}): string {
  return cn(LIST[opts.variant ?? 'segmented'], opts.className);
}

/**
 * Class of a tab. With `active` the state classes are explicit (links of ProjectTabs, controlled tabs); without it
 * they follow `aria-selected` (Radix triggers). Not `data-state`: a `Tip` around a trigger overwrites `data-state`.
 */
export function tabsTriggerVariants(
  opts: { variant?: TabsVariant; active?: boolean; className?: string } = {},
): string {
  const t = TRIGGER[opts.variant ?? 'segmented'];
  const state = opts.active === undefined ? t.aria : opts.active ? t.on : t.off;
  return cn(t.base, state, opts.className);
}

export const Tabs = TabsPrimitive.Root;
export const TabsContent = TabsPrimitive.Content;

export function TabsList({
  variant,
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.List> & { variant?: TabsVariant }) {
  return <TabsPrimitive.List className={tabsListVariants({ variant, className })} {...props} />;
}

export function TabsTrigger({
  variant,
  active,
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Trigger> & { variant?: TabsVariant; active?: boolean }) {
  return <TabsPrimitive.Trigger className={tabsTriggerVariants({ variant, active, className })} {...props} />;
}
