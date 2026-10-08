import { createContext, useContext } from 'react';
import type { useSortable } from '@dnd-kit/sortable';

export type HandleProps = Pick<ReturnType<typeof useSortable>, 'attributes' | 'listeners' | 'setActivatorNodeRef'>;
const HandleContext = createContext<HandleProps | null>(null);

/** Provides the `DragHandle` of a sortable item rendered outside `SortableList` (e.g. a board column); null = none. */
export const DragHandleProvider = HandleContext.Provider;

/** The drag handle of the enclosing sortable item; renders nothing outside a SortableList or while it is disabled. */
export function DragHandle({ className = '', title = 'Drag to reorder (or focus, press Space, then the arrow keys)' }: { className?: string; title?: string }) {
  const handle = useContext(HandleContext);
  if (!handle) return null;
  return (
    <button
      type="button"
      ref={handle.setActivatorNodeRef}
      {...handle.attributes}
      {...handle.listeners}
      aria-label="Reorder"
      title={title}
      style={{ touchAction: 'none' }}
      className={`shrink-0 cursor-grab select-none rounded px-1 text-dot-idle hover:bg-surface-muted hover:text-fg active:cursor-grabbing ${className}`}
    >
      {'⠿'}
    </button>
  );
}
