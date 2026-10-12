import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { DragHandleProvider } from '@/components/common/DragHandle';
import type { ArrowKey } from '@/lib/tasks/board';

/**
 * A sortable board card: provides the card's `DragHandle` (pointer, touch and dnd-kit keyboard drag) and forwards
 * Alt+Arrow key presses from anywhere inside the card to `onKeyMove`.
 */
export function KanbanItem({
  id,
  disabled,
  onKeyMove,
  children,
}: {
  id: string;
  disabled: boolean;
  onKeyMove: (key: ArrowKey) => void;
  children: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition };
  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault(); // Alt+Left/Right would otherwise navigate the browser history
      onKeyMove(e.key);
    }
  };
  return (
    <div ref={setNodeRef} style={style} data-task-id={id} onKeyDown={onKeyDown} className={isDragging ? 'opacity-50' : undefined}>
      <DragHandleProvider value={disabled ? null : { attributes, listeners, setActivatorNodeRef }}>
        {children}
      </DragHandleProvider>
    </div>
  );
}
