import { createContext, useContext } from 'react';
import type { CSSProperties, ElementType, ReactNode } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { dropMove } from '../lib/reorder';

export type HandleProps = Pick<ReturnType<typeof useSortable>, 'attributes' | 'listeners' | 'setActivatorNodeRef'>;
const HandleContext = createContext<HandleProps | null>(null);

/** Provides the `DragHandle` of a sortable item rendered outside `SortableList` (e.g. a board column); null = none. */
export const DragHandleProvider = HandleContext.Provider;

/**
 * Vertical drag & drop list (dnd-kit; mouse, touch and keyboard: focus a handle, Space to lift, arrows, Space to
 * drop, Esc to cancel). On drop it calls `onMove(id, beforeId)` with the new next sibling (null = end), the
 * move-before form of the server's move routes. `disabled` renders the items without handles. With `complete`
 * false (more rows exist after `items`), a drop that needs the unloaded rows calls `onNeedMore` instead (see
 * dropMove); a drop right after the last row may be sent as that row moving up.
 */
export function SortableList<T extends { id: string }>({
  items,
  onMove,
  complete = true,
  onNeedMore,
  disabled = false,
  as: List = 'div',
  itemAs = 'div',
  className,
  itemClassName,
  label,
  children,
}: {
  items: T[];
  onMove: (id: string, beforeId: string | null) => void;
  /** Whether `items` is the whole list (false while more pages exist). */
  complete?: boolean;
  /** A drop needs rows after the loaded ones. */
  onNeedMore?: () => void;
  disabled?: boolean;
  as?: ElementType;
  itemAs?: ElementType;
  className?: string;
  itemClassName?: string;
  /** Item noun for the screen-reader announcements, e.g. "Task". */
  label: string;
  children: (item: T) => ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = items.map((i) => i.id);
  const position = (id: string | number) => ids.indexOf(String(id)) + 1;
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return;
    const m = dropMove(ids, String(active.id), ids.indexOf(String(over.id)), complete);
    if (m === 'load-more') onNeedMore?.();
    else if (m) onMove(m.id, m.beforeId);
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={onDragEnd}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) => `Picked up ${label} ${position(active.id)} of ${ids.length}.`,
          onDragOver: ({ over }) => (over ? `Over position ${position(over.id)} of ${ids.length}.` : undefined),
          onDragEnd: ({ over }) => (over ? `Dropped at position ${position(over.id)} of ${ids.length}.` : 'Dropped.'),
          onDragCancel: () => `Cancelled; the ${label.toLowerCase()} returned to its place.`,
        },
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        <List className={className}>
          {items.map((item) => (
            <SortableItem key={item.id} id={item.id} as={itemAs} className={itemClassName} disabled={disabled}>
              {children(item)}
            </SortableItem>
          ))}
        </List>
      </SortableContext>
    </DndContext>
  );
}

function SortableItem({
  id,
  as: Item,
  className,
  disabled,
  children,
}: {
  id: string;
  as: ElementType;
  className?: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  const style: CSSProperties = {
    transform: CSS.Translate.toString(transform),
    transition,
    position: 'relative',
    zIndex: isDragging ? 10 : undefined,
    opacity: isDragging ? 0.85 : undefined,
  };
  return (
    <Item ref={setNodeRef} style={style} className={className}>
      <HandleContext.Provider value={disabled ? null : { attributes, listeners, setActivatorNodeRef }}>
        {children}
      </HandleContext.Provider>
    </Item>
  );
}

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
