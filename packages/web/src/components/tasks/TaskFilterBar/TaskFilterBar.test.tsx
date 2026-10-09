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

describe('TaskFilterBar labels', () => {
  const labels = [
    { id: 'l1', projectId: 'p1', name: 'api', color: 'blue' as const, createdAt: '', updatedAt: '' },
    { id: 'l2', projectId: 'p1', name: 'bug', color: 'red' as const, createdAt: '', updatedAt: '' },
  ];
  const withLabels = (filters: UiFilters, list = labels) =>
    renderStatic(<TaskFilterBar filters={filters} counts={counts} agents={[]} labels={list} onChange={() => {}} />);

  it('shows the Labels multi-select only when the project has labels or the URL names one', () => {
    expect(trigger(render(EMPTY_FILTERS), 'Labels')).toBeUndefined();
    expect(trigger(withLabels(EMPTY_FILTERS), 'Labels')).toContain('All labels');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: ['gone'] }, []), 'Labels')).toContain('Labels: Unknown label');
  });

  it('summarises the picked labels or "No labels"; a label filter is active', () => {
    const picked = withLabels({ ...EMPTY_FILTERS, label: ['l2', 'l1'] });
    expect(trigger(picked, 'Labels')).toContain('Labels: api, bug');
    expect(picked).toContain('>Clear filters<');
    expect(trigger(withLabels({ ...EMPTY_FILTERS, label: 'none' }), 'Labels')).toContain('No labels');
  });
});
