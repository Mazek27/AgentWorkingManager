import { describe, expect, it } from 'vitest';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { layoutGraph } from '@/lib/graphLayout';
import { DependencyGraph } from './DependencyGraph';
import { nodeIdAt } from './useEdgeDrag';

const tasks = [
  graphTask('a', { title: 'Schema' }),
  graphTask('b', { title: 'API', blockedBy: ['a'] }),
  graphTask('c', { title: 'UI', blockedBy: ['b'] }),
  graphTask('d', { title: 'Docs', blockedBy: ['a'] }),
];

const render = () => {
  const layout = layoutGraph(tasks, { showDone: false });
  return { layout, html: renderStatic(<DependencyGraph layout={layout} tasks={tasks} onConnect={() => {}} />) };
};

describe('DependencyGraph', () => {
  it('is one SVG image sized to the layout', () => {
    const { layout, html } = render();
    expect(html).toContain(`role="img" aria-label="Dependency graph" width="${layout.width}" height="${layout.height}"`);
    expect(html).toContain('<marker id="awm-graph-arrow"');
  });

  it('renders every node as a link and every edge with an arrow', () => {
    const { html } = render();
    for (const t of tasks) expect(html).toContain(`aria-label="#${t.id} ${t.title} (To do)"`);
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

  it('shows no drag line or problem before a drag', () => {
    const { html } = render();
    expect(html).not.toContain('data-drag-line');
    expect(html).not.toContain('role="status"');
  });
});

describe('nodeIdAt', () => {
  const el = (id: string | null) => ({
    closest: (sel: string) => (sel === '[data-node-id]' && id ? ({ getAttribute: (a: string) => (a === 'data-node-id' ? id : null) } as unknown as Element) : null),
  });

  it('finds the node an element belongs to', () => {
    expect(nodeIdAt(el('b'))).toBe('b');
    expect(nodeIdAt(el(null))).toBeNull();
    expect(nodeIdAt(null)).toBeNull();
  });
});
