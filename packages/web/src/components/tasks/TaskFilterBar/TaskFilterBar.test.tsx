import { describe, expect, it } from 'vitest';
import { EMPTY_FILTERS, type FilterCounts, type UiFilters } from '@/lib/taskFilters';
import { renderStatic } from '@/test/renderStatic';
import { TaskFilterBar } from './TaskFilterBar';

const counts: FilterCounts = { all: 3, todo: 1, in_progress: 1, blocked: 0, done: 1, orphaned: 0, needsInput: 0, archived: 0 };
const render = (filters: UiFilters, extra: { hideSort?: boolean } = {}) =>
  renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} onChange={() => {}} {...extra} />);

const trigger = (html: string, label: string) =>
  new RegExp(`<button[^>]*aria-label="${label}"[^>]*>.*?</button>`).exec(html)?.[0];

describe('TaskFilterBar priority and sort', () => {
  it('has a Priority multi-select (placeholder "All priorities") and a Sort select (board order by default)', () => {
    const html = render(EMPTY_FILTERS);
    expect(trigger(html, 'Priority')).toContain('All priorities');
    expect(trigger(html, 'Priority')).toContain('aria-haspopup="dialog"');
    expect(trigger(html, 'Sort')).toContain('role="combobox"');
    expect(html).toContain('Sort: board order');
    expect(html).not.toContain('>Clear filters<');
  });

  it('summarises the picked priorities; a priority filter is active, the sort alone is not', () => {
    expect(trigger(render({ ...EMPTY_FILTERS, priority: ['p0', 'p1'] }), 'Priority')).toContain('Priority: P0, P1');
    expect(render({ ...EMPTY_FILTERS, priority: ['p0'] })).toContain('>Clear filters<');
    expect(render({ ...EMPTY_FILTERS, sort: 'priority' })).not.toContain('>Clear filters<');
  });

  it('hideSort drops the Sort select (the board keeps board order)', () => {
    const html = render(EMPTY_FILTERS, { hideSort: true });
    expect(trigger(html, 'Sort')).toBeUndefined();
    expect(trigger(html, 'Priority')).toBeDefined();
  });
});
