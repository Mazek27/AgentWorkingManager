import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FilteredSummary } from './FilteredSummary';

const render = (active: boolean, shown: number, total: number) =>
  renderToStaticMarkup(<FilteredSummary active={active} shown={shown} total={total} onClear={() => {}} />);

describe('FilteredSummary', () => {
  it('renders nothing without active filters', () => {
    expect(render(false, 0, 12)).toBe('');
  });

  it('shows "N of M tasks" as a live region while filtered', () => {
    const html = render(true, 3, 12);
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('>3 of 12 tasks<');
    expect(html).not.toContain('No tasks match');
    expect(render(true, 1, 1)).toContain('1 of 1 task<');
  });

  it('offers Clear filters when nothing matches', () => {
    const html = render(true, 0, 12);
    expect(html).toContain('No tasks match these filters');
    expect(html).toContain('Clear filters</button>');
  });
});
