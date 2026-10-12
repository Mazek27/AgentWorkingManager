import { describe, expect, it } from 'vitest';
import type { Active, Over } from '@dnd-kit/core';
import { columnId } from '@/components/board/KanbanColumn';
import type { BoardColumns } from '@/lib/tasks/board';
import { boardAccessibility, containerOf } from './dnd';

const cols: BoardColumns = { todo: ['a', 'b'], in_progress: ['c'], in_review: [], blocked: [], done: ['d'] };

describe('containerOf', () => {
  it('maps a card id to its column and a column id to its status', () => {
    expect(containerOf(cols, 'b')).toBe('todo');
    expect(containerOf(cols, 'd')).toBe('done');
    expect(containerOf(cols, columnId('blocked'))).toBe('blocked');
    expect(containerOf(cols, 'zz')).toBeNull();
    expect(containerOf(cols, 'column:nope')).toBeNull();
  });
});

describe('boardAccessibility', () => {
  const a11y = boardAccessibility(
    (id) => (id === 'c' ? 'Fix login' : 'task'),
    (id) => containerOf(cols, id),
  );
  const active = { id: 'c' } as Active;
  const over = (id: string) => ({ id }) as Over;

  it('announces pick up, hover, drop and cancel with the task title and column', () => {
    const an = a11y.announcements!;
    expect(an.onDragStart({ active })).toBe('Picked up task "Fix login".');
    expect(an.onDragOver({ active, over: over(columnId('done')) })).toBe('Task "Fix login" is over Done.');
    expect(an.onDragOver({ active, over: null })).toBeUndefined();
    expect(an.onDragEnd({ active, over: over('d') })).toBe('Dropped task "Fix login" in In progress.');
    expect(an.onDragEnd({ active, over: null })).toBe('Dropped.');
    expect(an.onDragCancel({ active, over: null })).toBe('Cancelled; task "Fix login" returned to its place.');
    expect(a11y.screenReaderInstructions?.draggable).toContain('Alt plus an arrow key');
  });
});
