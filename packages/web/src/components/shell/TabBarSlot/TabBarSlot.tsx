import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** The tab bar's below slot element (set by ProjectTabs once mounted); null outside a ProjectLayout. */
export const TabBarSlotContext = createContext<HTMLElement | null>(null);

/** The tab row's inline slot element, right of the tabs (set by ProjectTabs once mounted); null outside a ProjectLayout. */
export const TabBarInlineSlotContext = createContext<HTMLElement | null>(null);

/**
 * Renders its children into a slot of the project tab bar: `below` (default) is the right-aligned line under the tabs
 * (search box on Board, range control on Metrics), `inline` sits on the tab row itself (range control on Timeline).
 * A page mounts it anywhere in its tree; nothing renders while no slot exists (outside ProjectLayout, or in static
 * server rendering).
 */
export function TabBarSlot({ children, placement = 'below' }: { children: ReactNode; placement?: 'below' | 'inline' }) {
  const below = useContext(TabBarSlotContext);
  const inline = useContext(TabBarInlineSlotContext);
  const el = placement === 'inline' ? inline : below;
  if (!el) return null;
  return createPortal(children, el);
}
