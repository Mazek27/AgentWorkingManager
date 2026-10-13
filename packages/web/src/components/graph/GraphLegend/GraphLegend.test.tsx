import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { GraphLegend } from './GraphLegend';

describe('GraphLegend', () => {
  it('lists every status, then blocks and blocked chain samples', () => {
    const html = renderStatic(<GraphLegend />);
    expect(html).toContain('aria-label="Legend"');
    for (const label of ['To do', 'In progress', 'Blocked', 'In review', 'Done', 'blocks', 'blocked chain']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('stroke-red');
    expect(html).toContain('bg-line');
  });

  it('drops the node-ring entries', () => {
    const html = renderStatic(<GraphLegend showRelations />);
    for (const label of ['Orphaned', 'Needs input', 'Critical path']) expect(html).not.toContain(label);
  });

  it('adds related (dashed) and duplicate (dotted) only with relations', () => {
    expect(renderStatic(<GraphLegend />)).not.toContain('related');
    const html = renderStatic(<GraphLegend showRelations />);
    expect(html).toContain('related');
    expect(html).toContain('duplicate');
    expect(html).toContain('stroke-dasharray="4 3"');
    expect(html).toContain('stroke-dasharray="1 3"');
  });
});
