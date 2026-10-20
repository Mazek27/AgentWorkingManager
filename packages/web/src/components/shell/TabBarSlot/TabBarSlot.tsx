import type { ReactNode } from 'react';
import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import { useMediaQuery } from '@/hooks/useMediaQuery';

/** The tab bar's below slot element (set by ProjectTabs once mounted); null outside a ProjectLayout. */
export const TabBarSlotContext = createContext<HTMLElement | null>(null);

/** The tab row's inline slot element, right of the tabs (set by ProjectTabs once mounted); null outside a ProjectLayout. */
export const TabBarInlineSlotContext = createContext<HTMLElement | null>(null);

/**
 * Where a `TabBarSlot` goes: `below` (default) is the right-aligned line under the tabs, `inline` the tab row itself,
 * `inline-wide` the tab row from the xl breakpoint (1280px) and the below line under it, for a toolbar too wide to
 * share the row with the tabs on a narrower window (the tabs would scroll away behind it).
 */
export type TabBarSlotPlacement = 'below' | 'inline' | 'inline-wide';

/** The xl breakpoint, from which an `inline-wide` slot sits on the tab row. */
export const TAB_BAR_WIDE_QUERY = '(min-width: 1280px)';

/** The slot an `inline-wide` placement resolves to, given whether the window is at least xl wide. */
export function resolveTabBarPlacement(placement: TabBarSlotPlacement, wide: boolean): 'below' | 'inline' {
  if (placement === 'inline-wide') return wide ? 'inline' : 'below';
  return placement;
}

/**
 * Renders its children into a slot of the project tab bar (see `TabBarSlotPlacement`): below for the Board search box,
 * inline for the Timeline range control, inline-wide for the Metrics and Sprints toolbars. A page mounts it anywhere in
 * its tree; nothing renders while no slot exists (outside ProjectLayout, or in static server rendering).
 */
export function TabBarSlot({
  children,
  placement = 'below',
}: {
  children: ReactNode;
  placement?: TabBarSlotPlacement;
}) {
  const below = useContext(TabBarSlotContext);
  const inline = useContext(TabBarInlineSlotContext);
  const wide = useMediaQuery(TAB_BAR_WIDE_QUERY);
  const el = resolveTabBarPlacement(placement, wide) === 'inline' ? inline : below;
  if (!el) return null;
  return createPortal(children, el);
}
