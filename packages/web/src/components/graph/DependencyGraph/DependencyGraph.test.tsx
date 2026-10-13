import type { TaskRelationEdge } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { layoutGraph } from '@/lib/tasks/graphLayout';
import { DependencyGraph } from './DependencyGraph';

const tasks = [
  graphTask('a', { title: 'Schema' }),
  graphTask('b', { title: 'API', blockedBy: ['a'] }),
  graphTask('c', { title: 'UI', blockedBy: ['b'] }),
  graphTask('d', { title: 'Docs', blockedBy: ['a'] }),
];

const render = (dropTarget: string | null = null) => {
  const layout = layoutGraph(tasks, { showDone: false });
  return { layout, html: renderStatic(<DependencyGraph layout={layout} dropTarget={dropTarget} />) };
};

describe('DependencyGraph', () => {
  it('is one SVG image sized to the layout', () => {
    const { layout, html } = render();
    expect(html).toContain(`role="img" aria-label="Dependency graph" width="${layout.width}" height="${layout.height}"`);
    expect(html).toContain('<marker id="awm-graph-arrow"');
  });

  it('renders every node as a link with a drag handle and every edge with an arrow', () => {
    const { html } = render();
    for (const t of tasks) {
      expect(html).toContain(`aria-label="#${t.id} ${t.title} (To do)"`);
      expect(html).toContain(`data-handle="${t.id}"`);
    }
    expect([...html.matchAll(/data-edge="/g)]).toHaveLength(3);
    expect(html).toContain('marker-end="url(#awm-graph-arrow)"');
  });

  it('draws the critical chain bold and thick, the other branch thin', () => {
    const { html } = render();
    expect(html).toMatch(/data-edge="a-&gt;b" data-critical="true"[^>]*stroke-width="2.5"/);
    expect(html).toMatch(/data-edge="b-&gt;c" data-critical="true"/);
    expect(html).toMatch(/data-edge="a-&gt;d" d="[^"]*" stroke-width="1.25"/);
    const critical = [...html.matchAll(/data-node-id="(\w+)" data-critical="true"/g)].map((m) => m[1]);
    expect(critical.sort()).toEqual(['a', 'b', 'c']);
  });

  it('highlights the drop target of a drag in progress', () => {
    const { html } = render('d');
    expect(html).toMatch(/data-node-id="d"[^]*?stroke-width="2" class="fill-chip stroke-accent/);
    expect(render().html).not.toContain('class="fill-chip stroke-accent');
  });

  it('draws relations dashed (relates) and dotted with an arrow (duplicates) before the dependency edges', () => {
    const relations: TaskRelationEdge[] = [
      { taskId: 'c', relatedTaskId: 'd', kind: 'relates', createdAt: '2026-10-09T00:00:00.000Z' },
      { taskId: 'd', relatedTaskId: 'a', kind: 'duplicates', createdAt: '2026-10-09T00:00:00.000Z' },
    ];
    const layout = layoutGraph(tasks, { showDone: false, relations });
    const html = renderStatic(<DependencyGraph layout={layout} />);
    expect(html).toContain('aria-label="Dependency graph with relations"');
    expect(html).toMatch(/data-relation="c-&gt;d" data-kind="relates"[^>]*stroke-dasharray="4 3"/);
    expect(html).toMatch(/data-relation="d-&gt;a" data-kind="duplicates"[^>]*stroke-dasharray="1 3" stroke-linecap="round" marker-end="url\(#awm-graph-arrow-dup\)"/);
    expect(html).toContain('<marker id="awm-graph-arrow-dup"');
    expect(html.indexOf('data-relation=')).toBeLessThan(html.indexOf('data-edge='));
    expect([...html.matchAll(/data-relation="c-&gt;d"[^>]*marker-end/g)]).toHaveLength(0);
  });
});
