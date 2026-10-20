import type { TaskWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { GraphNode as GraphNodeData } from '@/lib/tasks/graphLayout';
import { graphTask } from '@/test/graphFixtures';
import { renderStatic } from '@/test/renderStatic';
import { GraphNodeCard, hiddenEdgesTip, outlineTip } from './GraphNodeCard';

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

const render = (
  n: GraphNodeData,
  opts: { pickFrom?: string | null; pickFromKey?: string | null; dropTarget?: boolean } = {},
) =>
  renderStatic(
    <GraphNodeCard
      node={n}
      pickFrom={opts.pickFrom ?? null}
      pickFromKey={opts.pickFromKey}
      dropTarget={opts.dropTarget}
    />,
  );

describe('GraphNodeCard', () => {
  it('is an HTML box with data-node-id, absolutely placed at its position and sized to the node', () => {
    const html = render(node());
    expect(html).toMatch(
      /^<div data-node-id="a1" class="absolute" style="left:12px;top:84px;width:200px;height:84px">/,
    );
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('foreignObject');
    expect(html).not.toContain('title=');
  });

  it('the card is a link to the task page named by key, full title and status: key line, one-line title', () => {
    const html = render(
      node({ id: 'a1', title: 'A very long task title that does not fit into the node box', status: 'in_review' }),
    );
    expect(html).toContain('href="/projects/p1/tasks/a1"');
    expect(html).toContain('aria-label="#a1 A very long task title that does not fit into the node box (In review)"');
    // The board card (white, 1px line border, 10px radius), padding 9px 10px, a column with 4px gaps.
    expect(html).toMatch(
      /<a href="[^"]*" aria-label="[^"]*" class="border border-line bg-surface rounded-board relative flex h-full w-full flex-col gap-1 [^"]*px-2\.5 py-\[9px\]/,
    );
    expect(html).toContain('<span class="font-mono text-[11px] leading-4 text-muted">#a1</span>');
    expect(html).toContain(
      '<span class="truncate text-[13px] leading-[18px] font-semibold text-fg">A very long task title that does not fit into the node box</span>',
    );
    const keyed = render(node({ key: 'AWM-7', title: 'Keyed' }));
    expect(keyed).toContain('>AWM-7</span>');
    expect(keyed).toContain('aria-label="AWM-7 Keyed (To do)"');
  });

  it('shows the amber "no handoff" chip on a done node without a handoff summary and names it in the link', () => {
    const html = render(node({ status: 'done', hasHandoff: false }));
    expect(html).toMatch(/<span data-chips=""[^>]*>.*no handoff/);
    expect(html).toContain('data-tip="Done without a handoff summary"');
    expect(html).toContain('aria-label="#a1 Task a1 (Done), no handoff"');
    expect(render(node({ status: 'done', hasHandoff: true }))).not.toContain('no handoff');
    expect(render(node({ status: 'in_progress', hasHandoff: false }))).not.toContain('no handoff');
  });

  it('links to the open question when the task needs input', () => {
    expect(render(node({ openQuestions: 1 }))).toContain('href="/projects/p1/tasks/a1?focus=question"');
  });

  it('marks the critical path with data-critical only', () => {
    expect(render(node({}, { critical: true }))).toMatch(/^<div data-node-id="a1" data-critical="true"/);
    expect(render(node())).not.toContain('data-critical');
  });

  it('draws the outline rings with a tooltip each and names them in the link: orphaned red dashed, needs input purple, both nested', () => {
    const orphaned = render(node({ orphaned: true }));
    expect(orphaned).toMatch(
      /<span aria-hidden="true" data-outline="orphaned" class="absolute border-2 -inset-1 rounded-\[14px\] border-dashed border-red"[^>]*data-tip="Orphaned: its agent stopped responding"/,
    );
    expect(orphaned).not.toContain('data-outline="needs-input"');
    expect(orphaned).toContain('aria-label="#a1 Task a1 (To do), orphaned"');
    const both = render(node({ orphaned: true, openQuestions: 2 }));
    expect(both).toMatch(/data-outline="orphaned" class="absolute border-2 -inset-2 rounded-\[18px\]/);
    expect(both).toMatch(
      /data-outline="needs-input" class="absolute border-2 -inset-1 rounded-\[14px\] border-purple"/,
    );
    expect(both).toContain(`data-tip="${outlineTip('needs-input')}"`);
    expect(both).toContain('aria-label="#a1 Task a1 (To do), needs input, orphaned"');
    // Outer ring first, the card last: the card lies above the rings.
    expect(both.indexOf('data-outline="orphaned"')).toBeLessThan(both.indexOf('data-outline="needs-input"'));
    expect(both.indexOf('data-outline="needs-input"')).toBeLessThan(both.indexOf('<a '));
    expect(render(node())).not.toContain('data-outline');
  });

  it('shows the +N marker for dependencies outside the view, with a tooltip', () => {
    const html = render(node({}, { hiddenEdges: 2 }));
    expect(html).toMatch(
      /role="img" aria-label="2 prerequisites outside this view"[^>]*data-tip="2 prerequisites outside this view"[^>]*>\+2</,
    );
    expect(hiddenEdgesTip(2)).toBe('2 prerequisites outside this view');
    expect(hiddenEdgesTip(1)).toBe('1 prerequisite outside this view');
    expect(render(node())).not.toContain('outside this view');
  });

  it('has the drag handle on the right edge middle, a focusable button for the keyboard path', () => {
    const html = render(node());
    expect(html).toMatch(
      /<span data-handle="a1" role="button" tabindex="0" aria-pressed="false" aria-label="Drag, or press Enter, to make another task wait for this one" class="absolute top-1\/2 right-0 size-3 translate-x-1\/2 -translate-y-1\/2 cursor-crosshair/,
    );
    expect(html).toContain('data-tip="Drag to another task, or press Enter and pick it, to make it wait for this one"');
    // The handle sits inside the data-node-id box, after the link (not inside it).
    expect(html.indexOf('</a>')).toBeLessThan(html.indexOf('data-handle="a1"'));
  });

  it('marks the task picked as the prerequisite with the keyboard: pressed handle, accent border', () => {
    const html = render(node(), { pickFrom: 'a1' });
    expect(html).toMatch(
      /<span data-handle="a1"[^>]*aria-pressed="true" aria-label="#a1 is picked as the prerequisite: press Enter to cancel"/,
    );
    expect(html).toMatch(/<a [^>]*class="[^"]*border-accent ring-1 ring-accent"/);
    expect(html).toContain('aria-label="#a1 Task a1 (To do)"');
  });

  it('reads out task keys, not ids, in the handle and the pick labels when the tasks have one', () => {
    const keyed = node({ id: 'a1', key: 'AWM-7' });
    const html = render(keyed, { pickFrom: 'a1', pickFromKey: 'AWM-7' });
    expect(html).toContain('aria-label="AWM-7 is picked as the prerequisite: press Enter to cancel"');
    expect(render(keyed, { pickFrom: 'zz', pickFromKey: 'AWM-9' })).toContain('press Enter to make it wait for AWM-9"');
  });

  it('highlights the drop target of a drag in progress', () => {
    expect(render(node(), { dropTarget: true })).toMatch(/<a [^>]*class="[^"]*border-accent ring-1 ring-accent"/);
    expect(render(node())).not.toMatch(/<a [^>]*class="[^"]* border-accent ring-1 ring-accent"/);
  });

  it('while another task is picked, the node offers to wait for it', () => {
    const html = render(node(), { pickFrom: 'zz' });
    expect(html).toContain('aria-label="#a1 Task a1 (To do), press Enter to make it wait for #zz"');
    expect(html).toMatch(/aria-pressed="false"/);
  });

  it('shows the chip row: Priority square for P0 / P1 only, then the State chip, then the Data ring "N blocks"', () => {
    const row = render(node({ status: 'blocked', priority: 'p0' }, { blocks: 3 }));
    expect(row).toContain('data-chips=""');
    const p0 = row.indexOf('>P0<');
    const state = row.indexOf('Blocked<');
    const blocks = row.indexOf('>3 blocks<');
    expect(p0).toBeGreaterThan(-1);
    expect(state).toBeGreaterThan(p0);
    expect(blocks).toBeGreaterThan(state);
    expect(render(node({ priority: 'p1' }))).toContain('>P1<');
    const plain = render(node({ priority: 'p2' }, { blocks: 1 }));
    expect(plain).not.toContain('>P2<');
    expect(plain).toContain('>1 block<');
    expect(render(node({ priority: 'p3' }))).not.toContain('>P3<');
    expect(render(node())).not.toContain('block<');
  });
});
