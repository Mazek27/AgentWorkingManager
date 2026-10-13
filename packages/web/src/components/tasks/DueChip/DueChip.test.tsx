import { describe, expect, it } from 'vitest';
import { addDays } from '@awm/shared';
import { localToday } from '@/lib/tasks/dueDate';
import { renderStatic } from '@/test/renderStatic';
import { DueChip } from './DueChip';

const today = localToday();

describe('DueChip', () => {
  it('overdue: red, semantic, days overdue with the date in the tooltip', () => {
    const due = addDays(today, -3);
    const html = renderStatic(<DueChip task={{ dueDate: due, status: 'in_progress' }} />);
    expect(html).toContain('3d overdue');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('font-semibold');
    expect(html).toContain(`data-tip="Due ${due} (3 days overdue)"`);
  });

  it('due soon is amber, later neutral', () => {
    const soon = renderStatic(<DueChip task={{ dueDate: today, status: 'todo' }} />);
    expect(soon).toContain('Due today');
    expect(soon).toContain('bg-amber-chip');
    const later = renderStatic(<DueChip task={{ dueDate: addDays(today, 10), status: 'todo' }} />);
    expect(later).toContain('Due ');
    expect(later).not.toContain('bg-amber-chip');
    expect(later).not.toContain('bg-red-bg');
  });

  it('renders nothing without a date (or from an old server) and for done tasks', () => {
    expect(renderStatic(<DueChip task={{ dueDate: null, status: 'todo' }} />)).toBe('');
    expect(renderStatic(<DueChip task={{ status: 'todo' }} />)).toBe('');
    expect(renderStatic(<DueChip task={{ dueDate: addDays(today, -3), status: 'done' }} />)).toBe('');
  });
});
