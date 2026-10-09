import { describe, expect, it } from 'vitest';
import { EMPTY_FILTERS, type FilterCounts } from '@/lib/taskFilters';
import { renderStatic } from '@/test/renderStatic';
import { TaskFilterBar } from './TaskFilterBar';

const counts: FilterCounts = { all: 4, todo: 1, in_progress: 1, blocked: 1, done: 1, orphaned: 0, needsInput: 0, archived: 0 };
const bar = (extra: Partial<Parameters<typeof TaskFilterBar>[0]> = {}) =>
  renderStatic(<TaskFilterBar filters={EMPTY_FILTERS} counts={counts} agents={[]} onChange={() => {}} {...extra} />);

describe('TaskFilterBar status tabs', () => {
  it('has no "In review" tab without the review gate or tasks in review', () => {
    const html = bar();
    expect(html).toContain('Blocked 1');
    expect(html).not.toContain('In review');
  });

  it('shows "In review" with the review gate, with tasks in review, or while it is the filter', () => {
    expect(bar({ showReview: true })).toContain('In review 0');
    expect(bar({ counts: { ...counts, in_review: 2 } })).toContain('In review 2');
    expect(bar({ filters: { ...EMPTY_FILTERS, status: 'in_review' } })).toContain('In review 0');
  });
});
