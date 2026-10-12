import { describe, expect, it } from 'vitest';
import { STATUSES } from '@awm/shared';
import { BADGE_TONE_CLASSES } from '@/lib/common/tones';
import { STATUS_ORDER, STATUS_STYLE, boardStatuses, showReviewColumn, statusLabel } from './status';

describe('STATUS_ORDER', () => {
  it('is the board / bar order and covers every status', () => {
    expect([...STATUS_ORDER]).toEqual(['todo', 'in_progress', 'blocked', 'in_review', 'done']);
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
        graph: { fill: 'fill-chip', stroke: 'stroke-col-todo', text: 'fill-fg-body' },
      },
      in_progress: {
        label: 'In progress',
        badge: 'accent',
        dot: 'accent',
        text: 'text-accent-text',
        bar: { projects: 'bg-accent', metrics: 'bg-accent' },
        mark: { glyph: '~', className: 'border-accent bg-accent-chip text-accent-text' },
        glyph: { glyph: '●', className: 'text-accent' },
        graph: { fill: 'fill-accent-chip', stroke: 'stroke-accent', text: 'fill-accent-text' },
      },
      blocked: {
        label: 'Blocked',
        badge: 'amber',
        dot: 'amber',
        text: 'text-amber-text',
        bar: { projects: 'bg-amber', metrics: 'bg-amber-bar' },
        mark: { glyph: '!', className: 'border-amber bg-amber-chip text-amber-text' },
        glyph: { glyph: '●', className: 'text-amber' },
        graph: { fill: 'fill-amber-chip', stroke: 'stroke-amber', text: 'fill-amber-text' },
      },
      in_review: {
        label: 'In review',
        badge: 'purple',
        dot: 'purple',
        text: 'text-purple-text',
        bar: { projects: 'bg-purple', metrics: 'bg-purple' },
        mark: { glyph: '◎', className: 'border-purple bg-purple-chip text-purple-text' },
        glyph: { glyph: '◐', className: 'text-purple' },
        graph: { fill: 'fill-purple-chip', stroke: 'stroke-purple', text: 'fill-purple-text' },
      },
      done: {
        label: 'Done',
        badge: 'green',
        dot: 'green',
        text: 'text-green-text',
        bar: { projects: 'bg-green', metrics: 'bg-green' },
        mark: { glyph: '✓', className: 'border-green bg-green text-white' },
        glyph: { glyph: '✓', className: 'font-bold text-green' },
        graph: { fill: 'fill-green-chip', stroke: 'stroke-green', text: 'fill-green-text' },
      },
    });
  });

  it('labels and badge classes', () => {
    expect(STATUS_ORDER.map(statusLabel)).toEqual(['To do', 'In progress', 'Blocked', 'In review', 'Done']);
    expect(BADGE_TONE_CLASSES[STATUS_STYLE.todo.badge]).toBe('bg-chip text-fg-body');
    expect(BADGE_TONE_CLASSES[STATUS_STYLE.in_progress.badge]).toBe('bg-accent-chip text-accent-text');
    expect(BADGE_TONE_CLASSES[STATUS_STYLE.blocked.badge]).toBe('bg-amber-chip text-amber-text');
    expect(BADGE_TONE_CLASSES[STATUS_STYLE.in_review.badge]).toBe('bg-purple-chip text-purple-text');
    expect(BADGE_TONE_CLASSES[STATUS_STYLE.done.badge]).toBe('bg-green-chip text-green-text');
  });

  it('column squares: todo grey, in progress accent, blocked amber, in review purple, done green', () => {
    expect(STATUS_ORDER.map((s) => STATUS_STYLE[s].dot)).toEqual(['todo', 'accent', 'amber', 'purple', 'green']);
  });
});

describe('boardStatuses', () => {
  it('drops the In review column unless it is shown (review gate on, or tasks in review)', () => {
    expect(boardStatuses(false)).toEqual(['todo', 'in_progress', 'blocked', 'done']);
    expect(boardStatuses(true)).toEqual(['todo', 'in_progress', 'blocked', 'in_review', 'done']);
  });
});

describe('showReviewColumn', () => {
  it('is on with the review gate or while tasks are in review, off (no In review query) otherwise', () => {
    expect(showReviewColumn(false, 0)).toBe(false);
    expect(showReviewColumn(undefined, 0)).toBe(false);
    expect(showReviewColumn(true, 0)).toBe(true);
    expect(showReviewColumn(false, 2)).toBe(true);
  });
});
