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
    expect(html).toMatch(/min-w-0 truncate">Milestone: <span[^>]*>all</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Show done</);
  });

  it('shows the selected milestone and the pressed toggle', () => {
    const html = renderStatic(<GraphToolbar {...props({ milestone: 'm1', showDone: true })} />);
    expect(html).toMatch(/min-w-0 truncate">Milestone: <span[^>]*>v1\.0</);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show done</);
    const none = renderStatic(<GraphToolbar {...props({ milestone: 'none' })} />);
    expect(none).toMatch(/min-w-0 truncate">Milestone: <span[^>]*>none</);
  });

  it('is compact like the mockup: a content-width 12px select, 12px/500 toggles with the accent tint when pressed', () => {
    const off = renderStatic(<GraphToolbar {...props()} />);
    expect(off).not.toContain('invisible'); // no widest-option sizing grid
    expect(off).toMatch(/role="combobox"[^>]*class="[^"]*py-1\.5[^"]*text-xs/);
    expect(off).toMatch(/aria-pressed="false"[^>]*class="[^"]*rounded-ctl[^"]*px-2\.5[^"]*text-xs font-medium[^"]*"/);
    expect(off).not.toContain('bg-primary-btn');
    const on = renderStatic(<GraphToolbar {...props({ showDone: true })} />);
    expect(on).toMatch(
      /aria-pressed="true"[^>]*class="[^"]*border-accent-glow bg-accent-chip[^"]*text-accent-text[^"]*"/,
    );
    expect(on).not.toContain('bg-primary-btn');
  });

  it('shows the counts', () => {
    expect(renderStatic(<GraphToolbar {...props()} />)).toContain('5 tasks · 1 dependency · 2 unlinked');
  });

  it('renders the legend below the controls, without relation samples by default', () => {
    const html = renderStatic(<GraphToolbar {...props()} />);
    const legend = html.slice(html.indexOf('aria-label="Legend"'));
    for (const label of ['To do', 'Done', 'blocks', 'blocked chain']) expect(legend).toContain(label);
    for (const label of ['Orphaned', 'Needs input', 'Critical path', 'related']) expect(legend).not.toContain(label);
  });

  it('shows the Show relations toggle and the related / duplicate samples only with relations', () => {
    const none = renderStatic(<GraphToolbar {...props({ onShowRelationsChange: () => {} })} />);
    expect(none).not.toContain('Show relations');
    expect(none).not.toContain('related');
    const html = renderStatic(<GraphToolbar {...props({ hasRelations: true, onShowRelationsChange: () => {} })} />);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Show relations</);
    expect(html).toContain('related');
    expect(html).toContain('duplicate');
    const off = renderStatic(
      <GraphToolbar {...props({ hasRelations: true, showRelations: false, onShowRelationsChange: () => {} })} />,
    );
    expect(off).toMatch(/aria-pressed="false"[^>]*>Show relations</);
    expect(off).not.toContain('related');
  });
});
