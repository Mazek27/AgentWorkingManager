import { addDays } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { localToday } from '@/lib/tasks/dueDate';
import { renderStatic } from '@/test/renderStatic';
import { DueChip, isOverdue } from './DueChip';

const today = localToday();

describe('DueChip', () => {
  it('overdue: red, semantic, days overdue with the date in the tooltip', () => {
    const due = addDays(today, -3);
    const html = renderStatic(<DueChip task={{ dueDate: due, status: 'in_progress' }} />);
    expect(html).toContain('3d overdue');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('font-semibold');
    expect(html).toContain('<svg');
    expect(html).toContain(`data-tip="Due ${due} (3 days overdue)"`);
  });

  it('due soon is an amber Data chip (mono ring), later neutral', () => {
    const soon = renderStatic(<DueChip task={{ dueDate: today, status: 'todo' }} />);
    expect(soon).toContain('Due today');
    expect(soon).toContain('bg-amber-chip');
    expect(soon).toContain('font-mono');
    expect(soon).toContain('--color-amber-ring');
    expect(soon).not.toContain('font-semibold');
    const later = renderStatic(<DueChip task={{ dueDate: addDays(today, 10), status: 'todo' }} />);
    expect(later).toContain('Due ');
    expect(later).not.toContain('bg-amber-chip');
    expect(later).not.toContain('bg-red-bg');
    expect(soon).not.toContain('<svg');
    expect(later).toContain('font-mono');
    expect(later).toContain('bg-transparent');
    expect(later).not.toContain('font-semibold');
    expect(later).not.toContain('<svg');
  });

  it('only= renders just the matching slot', () => {
    const over = { dueDate: addDays(today, -1), status: 'todo' as const };
    const later = { dueDate: addDays(today, 10), status: 'todo' as const };
    expect(renderStatic(<DueChip task={over} only="alert" />)).toContain('overdue');
    expect(renderStatic(<DueChip task={over} only="data" />)).toBe('');
    expect(renderStatic(<DueChip task={later} only="alert" />)).toBe('');
    expect(renderStatic(<DueChip task={later} only="data" />)).toContain('Due ');
    expect(isOverdue(over, today)).toBe(true);
    expect(isOverdue(later, today)).toBe(false);
  });

  it('renders nothing without a date (or from an old server) and for done tasks', () => {
    expect(renderStatic(<DueChip task={{ dueDate: null, status: 'todo' }} />)).toBe('');
    expect(renderStatic(<DueChip task={{ status: 'todo' }} />)).toBe('');
    expect(renderStatic(<DueChip task={{ dueDate: addDays(today, -3), status: 'done' }} />)).toBe('');
  });
});
