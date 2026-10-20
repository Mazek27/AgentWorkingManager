import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CriteriaChip } from './CriteriaChip';

describe('CriteriaChip', () => {
  it('renders nothing without criteria', () => {
    expect(renderToStaticMarkup(<CriteriaChip counts={{ total: 0, done: 0 }} status="todo" />)).toBe('');
  });

  it('is neutral with the count while open, green when all are ticked, amber on done / in review with open ones', () => {
    const open = renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 2 }} status="in_progress" />);
    expect(open).toContain('2/3');
    expect(open).not.toContain('bg-green-chip');
    expect(open).not.toContain('bg-amber-chip');
    expect(open).toContain('Acceptance criteria: 2 of 3 ticked');
    expect(open).toContain('bg-transparent');
    const complete = renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 3 }} status="done" />);
    expect(complete).toContain('bg-green-chip');
    const unticked = renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 2 }} status="done" />);
    expect(unticked).toContain('bg-amber-chip');
    expect(unticked).toContain('--color-amber-ring');
    expect(renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 2 }} status="in_review" />)).toContain(
      'bg-amber-chip',
    );
  });

  it('is a Data chip: mono with a ring in every tone', () => {
    for (const [done, status] of [
      [1, 'in_progress'],
      [3, 'done'],
      [1, 'in_review'],
    ] as const) {
      const html = renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done }} status={status} />);
      expect(html).toContain('font-mono');
      expect(html).toContain('shadow-[inset_0_0_0_1px_var(');
      expect(html).not.toContain('font-semibold');
    }
  });
});
