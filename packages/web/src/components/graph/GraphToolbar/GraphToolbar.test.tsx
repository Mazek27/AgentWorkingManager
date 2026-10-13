import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GraphToolbar, type GraphToolbarProps } from './GraphToolbar';

const props = (over: Partial<GraphToolbarProps> = {}): GraphToolbarProps => ({
  milestones: [{ id: 'm1', name: 'v1.0' }],
  milestone: '',
  onMilestoneChange: () => {},
  showDone: false,
  onShowDoneChange: () => {},
  counts: { tasks: 5, dependencies: 1, unlinked: 2 },
  ...over,
});

describe('GraphToolbar', () => {
  it('has the milestone select (All by default) and the Show done toggle, off', () => {
    const html = renderStatic(<GraphToolbar {...props()} />);
    expect(html).toMatch(/role="combobox"[^>]*aria-label="Milestone"/);
    expect(html).toContain('All milestones');
    expect(html).toMatch(/aria-pressed="false"[^>]*>Show done</);
  });

  it('shows the selected milestone and the pressed toggle', () => {
    const html = renderStatic(<GraphToolbar {...props({ milestone: 'm1', showDone: true })} />);
    expect(html).toMatch(/row-start-1 min-w-0 truncate"><span[^>]*>v1\.0</);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show done</);
    const none = renderStatic(<GraphToolbar {...props({ milestone: 'none' })} />);
    expect(none).toMatch(/row-start-1 min-w-0 truncate"><span[^>]*>No milestone</);
  });

  it('shows the counts', () => {
    expect(renderStatic(<GraphToolbar {...props()} />)).toContain('5 tasks · 1 dependency · 2 unlinked');
  });

  it('has a legend of every status, both outlines and the critical path', () => {
    const html = renderStatic(<GraphToolbar {...props()} />);
    const legend = html.slice(html.indexOf('aria-label="Legend"'));
    for (const label of ['To do', 'In progress', 'Blocked', 'In review', 'Done', 'Orphaned', 'Needs input', 'Critical path']) {
      expect(legend).toContain(label);
    }
    expect(legend).toContain('stroke-dasharray="4 2"');
  });

  it('shows the Relations toggle and the legend line only with relations', () => {
    const none = renderStatic(<GraphToolbar {...props({ onShowRelationsChange: () => {} })} />);
    expect(none).not.toContain('Relations');
    expect(none).not.toContain('dashed = related');
    const html = renderStatic(<GraphToolbar {...props({ hasRelations: true, onShowRelationsChange: () => {} })} />);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Relations</);
    expect(html).toContain('dashed = related');
    expect(html).toContain('dotted = duplicate');
    const off = renderStatic(<GraphToolbar {...props({ hasRelations: true, showRelations: false, onShowRelationsChange: () => {} })} />);
    expect(off).toMatch(/aria-pressed="false"[^>]*>Relations</);
    expect(off).not.toContain('dashed = related');
  });
});
