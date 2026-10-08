import { createContext, useContext } from 'react';
import type { useSortable } from '@dnd-kit/sortable';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/Tooltip';

export type HandleProps = Pick<ReturnType<typeof useSortable>, 'attributes' | 'listeners' | 'setActivatorNodeRef'>;
const HandleContext = createContext<HandleProps | null>(null);

/** Provides the `DragHandle` of a sortable item rendered outside `SortableList` (e.g. a board column); null = none. */
export const DragHandleProvider = HandleContext.Provider;

export const DRAG_HANDLE_TIP = 'Drag to reorder (or focus, press Space, then the arrow keys)';

/** The drag handle of the enclosing sortable item; renders nothing outside a SortableList or while it is disabled. */
export function DragHandle({
  className,
  tip,
  title,
}: {
  className?: string;
  /** Tooltip (default `DRAG_HANDLE_TIP`). */
  tip?: string;
  /** @deprecated Transitional alias of `tip` (WCR-11 removes it). */
  title?: string;
}) {
  const handle = useContext(HandleContext);
  if (!handle) return null;
  return (
    <Tip content={tip ?? title ?? DRAG_HANDLE_TIP}>
      <button
        type="button"
        ref={handle.setActivatorNodeRef}
        {...handle.attributes}
        {...handle.listeners}
        aria-label="Reorder"
        style={{ touchAction: 'none' }}
        className={cn(
          'shrink-0 cursor-grab select-none rounded px-1 text-dot-idle hover:bg-surface-muted hover:text-fg active:cursor-grabbing',
          className,
        )}
      >
        {'⠿'}
      </button>
    </Tip>
  );
}
