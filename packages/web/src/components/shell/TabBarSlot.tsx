import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** The tab bar's right-hand slot element (set by ProjectTabs once mounted); null outside a ProjectLayout. */
export const TabBarSlotContext = createContext<HTMLElement | null>(null);

/**
 * Renders its children into the right slot of the project tab bar (search box on Board, range control on
 * Timeline / Metrics). A page mounts it anywhere in its tree; nothing renders while no slot exists (outside
 * ProjectLayout, or in static server rendering).
 */
export function TabBarSlot({ children }: { children: ReactNode }) {
  const el = useContext(TabBarSlotContext);
  if (!el) return null;
  return createPortal(children, el);
}
