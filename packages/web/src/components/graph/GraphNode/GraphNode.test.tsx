import { describe, expect, it } from 'vitest';
import type { TaskWithCounts } from '@awm/shared';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import type { GraphNode as GraphNodeData } from '@/lib/tasks/graphLayout';
import { GraphNode, hiddenEdgesTip } from './GraphNode';

const node = (task: Partial<TaskWithCounts> = {}, extra: Partial<GraphNodeData> = {}): GraphNodeData => ({
  id: task.id ?? 'a1',
  task: graphTask(task.id ?? 'a1', task),
  layer: 0,
  order: 0,
  x: 12,
  y: 84,
  critical: false,
  hiddenEdges: 0,
  blocks: 0,
  ...extra,
});

const render = (n: GraphNodeData, pickFrom: string | null = null) =>
  renderStatic(
    <svg>
      <GraphNode node={n} pickFrom={pickFrom} />
    </svg>,
  );

describe('GraphNode', () => {
  it('is a link to the task page named by id, full title and status, placed at its position', () => {
    const html = render(node({ id: 'a1', title: 'A very long task title that does not fit into the node box', status: 'in_review' }));
    expect(html).toContain('href="/projects/p1/tasks/a1"');
    expect(html).toContain('aria-label="#a1 A very long task title that does not fit into the node box (In review)"');
    expect(html).toContain('transform="translate(12 84)"');
    expect(html).toContain('A very long task title that…');
    expect(html).toContain('fill-purple-chip');
    expect(html).toContain('stroke-purple');
    expect(html).not.toContain('title=');
  });

  it('links to the open question when the task needs input', () => {
    expect(render(node({ openQuestions: 1 }))).toContain('href="/projects/p1/tasks/a1?focus=question"');
  });

  it('uses the status colours of every status', () => {
    expect(render(node({ status: 'todo' }))).toContain('fill-chip');
    expect(render(node({ status: 'in_progress' }))).toContain('fill-accent-chip');
    expect(render(node({ status: 'blocked' }))).toContain('fill-amber-chip');
    expect(render(node({ status: 'done' }))).toContain('fill-green-chip');
  });

  it('marks the critical path: bold title and a 2px border', () => {
    const html = render(node({}, { critical: true }));
    expect(html).toContain('data-critical="true"');
    expect(html).toContain('text-[13px] font-semibold');
    expect(html).toContain('stroke-width="2"');
    const plain = render(node());
    expect(plain).not.toContain('data-critical');
    expect(plain).not.toContain('text-[13px] font-semibold');
  });

  it('draws the outline rings: orphaned red dashed, needs input purple, both nested', () => {
    const orphaned = render(node({ orphaned: true }));
    expect(orphaned).toMatch(/data-outline="orphaned"[^>]*stroke-dasharray="5 3"[^>]*stroke-red/);
    expect(orphaned).not.toContain('data-outline="needs-input"');
    const both = render(node({ orphaned: true, openQuestions: 2 }));
    expect(both).toMatch(/data-outline="needs-input" x="-4"/);
    expect(both).toMatch(/data-outline="orphaned" x="-8"/);
    expect(render(node())).not.toContain('data-outline');
  });

  it('shows the +N marker for dependencies outside the view, with a tooltip', () => {
    const html = render(node({}, { hiddenEdges: 2 }));
    expect(html).toContain('>+2</text>');
    expect(html).toContain(`data-tip="${hiddenEdgesTip(2)}"`);
    expect(hiddenEdgesTip(2)).toBe('2 prerequisites outside this view');
    expect(hiddenEdgesTip(1)).toBe('1 prerequisite outside this view');
    expect(render(node())).not.toContain('outside this view');
  });

  it('has the drag handle on the right edge, a focusable button for the keyboard path', () => {
    const html = render(node());
    expect(html).toMatch(
      /<circle data-handle="a1" role="button" tabindex="0" aria-pressed="false" aria-label="Drag, or press Enter, to make another task wait for this one"/,
    );
    expect(html).toMatch(/<circle[^>]*data-handle="a1"[^>]*cx="208" cy="28"/);
    expect(html).toContain('data-tip="Drag to another task, or press Enter and pick it, to make it wait for this one"');
  });

  it('marks the task picked as the prerequisite with the keyboard', () => {
    const html = render(node(), 'a1');
    expect(html).toMatch(/<circle[^>]*aria-pressed="true" aria-label="#a1 is picked as the prerequisite: press Enter to cancel"/);
    expect(html).toContain('stroke-width="2"');
    expect(html).toContain('aria-label="#a1 Task a1 (To do)"');
  });

  it('while another task is picked, the node offers to wait for it', () => {
    const html = render(node(), 'zz');
    expect(html).toContain('aria-label="#a1 Task a1 (To do), press Enter to make it wait for #zz"');
    expect(html).toMatch(/aria-pressed="false"/);
  });

  it('shows the chip row: State chip, Priority square for P0 / P1 only, Data ring "N blocks"', () => {
    const row = render(node({ status: 'blocked', priority: 'p0' }, { blocks: 3 }));
    expect(row).toContain('<foreignObject');
    expect(row).toContain('Blocked');
    expect(row).toContain('>P0<');
    expect(row).toContain('>3 blocks<');
    expect(render(node({ priority: 'p1' }))).toContain('>P1<');
    const plain = render(node({ priority: 'p2' }, { blocks: 1 }));
    expect(plain).not.toContain('>P2<');
    expect(plain).toContain('>1 block<');
    expect(render(node({ priority: 'p3' }))).not.toContain('>P3<');
    expect(render(node())).not.toContain('block<');
  });
});
