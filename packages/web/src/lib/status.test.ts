import { describe, expect, it } from 'vitest';
import { STATUSES } from '@awm/shared';
import { NEXT_STATUS, STATUS_ORDER, STATUS_STYLE, statusClasses, statusLabel } from './status';

describe('STATUS_ORDER', () => {
  it('is the board / bar order and covers every status', () => {
    expect([...STATUS_ORDER]).toEqual(['todo', 'in_progress', 'blocked', 'done']);
    expect([...STATUS_ORDER].sort()).toEqual([...STATUSES].sort());
  });
});

describe('STATUS_STYLE', () => {
  // Every class string spelled out, so colour drift shows up in review.
  it('keeps the status colours', () => {
    expect(STATUS_STYLE).toEqual({
      todo: {
        label: 'To do',
        badge: 'neutral',
        dot: 'todo',
        text: 'text-fg',
        bar: { projects: 'bg-col-todo', metrics: 'bg-dot-idle' },
        mark: { glyph: '', className: 'border-line-input text-transparent' },
        glyph: { glyph: '○', className: 'text-col-todo' },
      },
      in_progress: {
        label: 'In progress',
        badge: 'accent',
        dot: 'accent',
        text: 'text-accent-text',
        bar: { projects: 'bg-accent', metrics: 'bg-accent' },
        mark: { glyph: '~', className: 'border-accent bg-accent-chip text-accent-text' },
        glyph: { glyph: '●', className: 'text-accent' },
      },
      blocked: {
        label: 'Blocked',
        badge: 'amber',
        dot: 'amber',
        text: 'text-amber-text',
        bar: { projects: 'bg-amber', metrics: 'bg-amber-bar' },
        mark: { glyph: '!', className: 'border-amber bg-amber-chip text-amber-text' },
        glyph: { glyph: '●', className: 'text-amber' },
      },
      done: {
        label: 'Done',
        badge: 'green',
        dot: 'green',
        text: 'text-green-text',
        bar: { projects: 'bg-green', metrics: 'bg-green' },
        mark: { glyph: '✓', className: 'border-green bg-green text-white' },
        glyph: { glyph: '✓', className: 'font-bold text-green' },
      },
    });
  });

  it('labels and badge classes', () => {
    expect(STATUS_ORDER.map(statusLabel)).toEqual(['To do', 'In progress', 'Blocked', 'Done']);
    expect(statusClasses('todo')).toBe('bg-chip text-fg-body');
    expect(statusClasses('in_progress')).toBe('bg-accent-chip text-accent-text');
    expect(statusClasses('blocked')).toBe('bg-amber-chip text-amber-text');
    expect(statusClasses('done')).toBe('bg-green-chip text-green-text');
  });

  it('column squares: todo grey, in progress accent, blocked amber, done green', () => {
    expect(STATUS_ORDER.map((s) => STATUS_STYLE[s].dot)).toEqual(['todo', 'accent', 'amber', 'green']);
  });
});

describe('NEXT_STATUS', () => {
  it('cycles todo → in progress → done → todo; blocked → in progress', () => {
    expect(NEXT_STATUS).toEqual({ todo: 'in_progress', in_progress: 'done', done: 'todo', blocked: 'in_progress' });
  });
});
