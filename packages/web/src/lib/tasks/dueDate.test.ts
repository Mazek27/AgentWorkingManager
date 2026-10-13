import { describe, expect, it } from 'vitest';
import { dueLabel, dueState, dueTip, localToday, shortDate } from './dueDate';

describe('dueDate', () => {
  it('localToday is the local calendar day', () => {
    expect(localToday(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(localToday(new Date(2026, 11, 31, 0, 0))).toBe('2026-12-31');
  });

  it('dueState: overdue / soon (today..+2) / later; null without a date or when done; in_review is open', () => {
    const t = (dueDate: string | null | undefined, status: 'todo' | 'done' | 'in_review' = 'todo') =>
      dueState({ dueDate, status }, '2026-10-13');
    expect(t('2026-10-12')).toBe('overdue');
    expect(t('2026-10-12', 'in_review')).toBe('overdue');
    expect(t('2026-10-13')).toBe('soon');
    expect(t('2026-10-15')).toBe('soon');
    expect(t('2026-10-16')).toBe('later');
    expect(t('2026-10-01', 'done')).toBeNull();
    expect(t(null)).toBeNull();
    expect(t(undefined)).toBeNull();
    // Across a year end and the March DST change (calendar days, not hours).
    expect(dueState({ dueDate: '2027-01-01', status: 'todo' }, '2026-12-31')).toBe('soon');
    expect(dueState({ dueDate: '2026-03-28', status: 'todo' }, '2026-03-30')).toBe('overdue');
    expect(dueState({ dueDate: '2026-04-01', status: 'todo' }, '2026-03-29')).toBe('later');
  });

  it('labels and tips', () => {
    expect(dueLabel('2026-10-10', '2026-10-13')).toBe('3d overdue');
    expect(dueLabel('2026-10-13', '2026-10-13')).toBe('Due today');
    expect(dueLabel('2026-10-14', '2026-10-13')).toBe('Due tomorrow');
    expect(dueLabel('2026-10-20', '2026-10-13')).toBe('Due Oct 20');
    expect(shortDate('2027-01-02', '2026-12-31')).toBe('Jan 2, 2027');
    expect(dueTip('2026-10-12', '2026-10-13')).toBe('Due 2026-10-12 (1 day overdue)');
    expect(dueTip('2026-10-13', '2026-10-13')).toBe('Due 2026-10-13 (today)');
    expect(dueTip('2026-10-15', '2026-10-13')).toBe('Due 2026-10-15 (in 2 days)');
  });
});
