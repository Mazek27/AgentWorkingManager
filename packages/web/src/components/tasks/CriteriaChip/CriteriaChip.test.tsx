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
    expect(renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 3 }} status="done" />)).toContain('bg-green-chip');
    expect(renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 2 }} status="done" />)).toContain('bg-amber-chip');
    expect(renderToStaticMarkup(<CriteriaChip counts={{ total: 3, done: 2 }} status="in_review" />)).toContain('bg-amber-chip');
  });
});
