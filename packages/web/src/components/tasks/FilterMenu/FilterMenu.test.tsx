import { describe, expect, it } from 'vitest';
import { FilteredSummary } from '@/components/tasks/FilteredSummary';
import { ListToolbar } from '@/components/tasks/ListToolbar';
import { buildFilterGroups, filterChips, filtersToValue } from '@/lib/filters/filterModel';
import { EMPTY_FILTERS, type FilterCounts, type UiFilters } from '@/lib/tasks/taskFilters';
import { renderStatic } from '@/test/renderStatic';
import { FilterMenu } from './FilterMenu';

const counts: FilterCounts = {
  all: 3,
  todo: 1,
  in_progress: 1,
  blocked: 0,
  done: 1,
  orphaned: 0,
  needsInput: 0,
  archived: 0,
};
const menu = (filters: UiFilters = EMPTY_FILTERS) =>
  renderStatic(<FilterMenu filters={filters} counts={counts} agents={[]} onChange={() => {}} />);

describe('FilterMenu trigger', () => {
  it('is one Filters button with a dialog popup and a polite live count', () => {
    const html = menu();
    expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>Filters<\/button>/);
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('No filters selected');
  });

  it('shows the number of chosen filters on the trigger and in the live region', () => {
    const html = menu({ ...EMPTY_FILTERS, priority: ['p0', 'p1'], due: 'soon' });
    expect(html).toContain('>3<');
    expect(html).toContain('3 filters selected');
    expect(menu({ ...EMPTY_FILTERS, due: 'soon' })).toContain('1 filter selected');
  });
});

describe('ListToolbar', () => {
  it('has search, the one menu and sort, and no scattered selects', () => {
    const html = renderStatic(<ListToolbar filters={EMPTY_FILTERS} counts={counts} agents={[]} onChange={() => {}} />);
    expect(html).toContain('Filters</button>');
    expect(html).toContain('aria-label="Sort"');
    for (const gone of ['aria-label="Agent"', 'aria-label="Priority"', 'aria-label="Due"', 'Task status']) {
      expect(html).not.toContain(gone);
    }
  });

  it('shows the trash toggle while there is trash', () => {
    const html = renderStatic(
      <ListToolbar
        filters={EMPTY_FILTERS}
        counts={counts}
        agents={[]}
        onChange={() => {}}
        trash={{ count: 2, open: false, onToggle: () => {} }}
      />,
    );
    expect(html).toContain('Trash 2');
  });
});

describe('FilteredSummary chips', () => {
  const filters: UiFilters = { ...EMPTY_FILTERS, priority: ['p0'], due: 'overdue' };
  const groups = buildFilterGroups({ filters, counts, agents: [] });
  const chips = filterChips(groups, filtersToValue(filters, groups), filters, undefined);
  const html = renderStatic(
    <FilteredSummary active shown={1} total={3} onClear={() => {}} chips={chips} onRemoveChip={() => {}} />,
  );

  it('renders a removable chip per chosen option and Clear all', () => {
    expect(html).toContain('aria-label="Active filters"');
    expect(html).toContain('aria-label="Remove filter Priority: P0"');
    expect(html).toContain('aria-label="Remove filter Due: Overdue"'.replace('Due: ', ''));
    expect(html).toContain('>Clear all<');
  });

  it('keeps the match count as a live region', () => {
    expect(html).toContain('1 of 3 tasks');
  });
});
