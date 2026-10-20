import type { TaskRelationEdge } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { layoutGraph } from '@/lib/tasks/graphLayout';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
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
  it('is a data-graph group sized to the layout: a decorative SVG edge layer under HTML node cards', () => {
    const { layout, html } = render();
    expect(html).toContain(
      `<div role="group" aria-label="Dependency graph" data-graph="" class="relative select-none" style="width:${layout.width}px;height:${layout.height}px">`,
    );
    expect(html).toContain(
      `<svg aria-hidden="true" width="${layout.width}" height="${layout.height}" class="pointer-events-none absolute inset-0 block">`,
    );
    expect(html).toContain('<marker id="awm-graph-arrow"');
    expect(html).not.toContain('foreignObject');
    // The nodes are HTML boxes after the SVG, not inside it.
    const svgEnd = html.indexOf('</svg>');
    expect(html.indexOf('<div data-node-id=')).toBeGreaterThan(svgEnd);
    expect(html.slice(0, svgEnd)).not.toContain('data-node-id');
  });

  it('renders every node as an HTML data-node-id box with a link and a drag handle, every edge with an arrow', () => {
    const { html } = render();
    for (const t of tasks) {
      // What the drag's drop lookup (`closest('[data-node-id]')`) and the refocus selector find: box > link, then handle.
      expect(html).toMatch(
        new RegExp(
          `<div data-node-id="${t.id}"[^>]*class="absolute"[^>]*><a href="/projects/p1/tasks/${t.id}" aria-label="#${t.id} ${t.title} \\(To do\\)"`,
        ),
      );
      expect(html).toMatch(new RegExp(`<span data-handle="${t.id}" role="button" tabindex="0"`));
    }
    expect([...html.matchAll(/data-edge="/g)]).toHaveLength(3);
    expect(html).toContain('marker-end="url(#awm-graph-arrow)"');
  });

  it('draws edges 1.5px grey with small arrowheads; the critical chain is only marked, not thicker', () => {
    const { html } = render();
    expect(html).toMatch(
      /<marker id="awm-graph-arrow" viewBox="0 0 6 9" refX="6" refY="4.5" markerWidth="6" markerHeight="9" markerUnits="userSpaceOnUse"[^>]*><path d="M0 0l6 4.5L0 9z" class="fill-dot-idle"/,
    );
    expect(html).toMatch(
      /data-edge="a-&gt;b" data-critical="true" d="[^"]*" stroke-width="1.5" marker-end="url\(#awm-graph-arrow\)" class="stroke-dot-idle"/,
    );
    expect(html).toMatch(/data-edge="a-&gt;d" d="[^"]*" stroke-width="1.5"/);
    expect(html).not.toContain('stroke-width="2.5"');
    const critical = [...html.matchAll(/data-node-id="(\w+)" data-critical="true"/g)].map((m) => m[1]);
    expect(critical.sort()).toEqual(['a', 'b', 'c']);
  });

  it('draws the blocked chain red with a red arrowhead', () => {
    const blocked = [
      graphTask('x', { title: 'Stuck', status: 'blocked' }),
      graphTask('y', { blockedBy: ['x'] }),
      graphTask('z', { blockedBy: ['y'] }),
    ];
    const html = renderStatic(<DependencyGraph layout={layoutGraph(blocked, { showDone: false })} />);
    expect(html).toMatch(/<marker id="awm-graph-arrow-blocked"[^>]*><path d="M0 0l6 4.5L0 9z" class="fill-red"/);
    expect(html).toMatch(
      /data-edge="x-&gt;y"[^>]*data-blocked="true"[^>]*marker-end="url\(#awm-graph-arrow-blocked\)" class="stroke-red"/,
    );
    expect(html).toMatch(/data-edge="y-&gt;z"[^>]*data-blocked="true"/);
    expect(render().html).not.toContain('data-blocked');
  });

  it('highlights the drop target of a drag in progress', () => {
    const { html } = render('d');
    expect(html).toMatch(/<div data-node-id="d"[^>]*><a [^>]*class="[^"]*border-accent ring-1 ring-accent"/);
    expect(render().html).not.toContain('border-accent ring-1 ring-accent"');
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
    expect(html).toMatch(
      /data-relation="d-&gt;a" data-kind="duplicates"[^>]*stroke-dasharray="1 3" stroke-linecap="round" marker-end="url\(#awm-graph-arrow\)" class="stroke-muted"/,
    );
    expect(html.indexOf('data-relation=')).toBeLessThan(html.indexOf('data-edge='));
    expect([...html.matchAll(/data-relation="c-&gt;d"[^>]*marker-end/g)]).toHaveLength(0);
  });
});
