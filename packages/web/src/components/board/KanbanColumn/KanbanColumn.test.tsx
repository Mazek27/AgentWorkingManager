import { describe, expect, it } from 'vitest';
import type { WipStatus } from '@/lib/tasks/priority';
import { renderStatic } from '@/test/renderStatic';
import { KanbanColumn } from './KanbanColumn';

const render = (wip?: WipStatus) =>
  renderStatic(
    <KanbanColumn status="in_progress" ids={[]} count={5} highlight={false} disabled={false} wip={wip}>
      {null}
    </KanbanColumn>,
  );

const chipOf = (html: string) => /<span[^>]*aria-label="WIP [^"]*"[^>]*>[^<]*<\/span>/.exec(html)?.[0];

describe('KanbanColumn WIP chip', () => {
  it('shows no chip while the WIP limit is off; the header keeps the column count', () => {
    const html = render();
    expect(chipOf(html)).toBeUndefined();
    expect(html).toContain('>5</span>');
  });

  it('is a neutral square ring under the limit, with the limit in the tooltip', () => {
    const chip = chipOf(render({ max: 1, limit: 2, over: [] }));
    expect(chip).toContain('>1 / 2<');
    expect(chip).toContain('aria-label="WIP 1 of 2 per agent"');
    expect(chip).toContain('data-wip="under"');
    expect(chip).toContain('rounded-[4px]');
    expect(chip).toContain('bg-transparent');
    expect(chip).toContain('--color-line-input');
    expect(chip).not.toContain('amber');
    expect(chip).toContain('data-tip="WIP limit per agent: 2 (most held by one agent: 1)"');
  });

  it('is an amber tint (no ring) at the limit', () => {
    const chip = chipOf(render({ max: 2, limit: 2, over: [] }));
    expect(chip).toContain('>2 / 2<');
    expect(chip).toContain('data-wip="at"');
    expect(chip).toContain('bg-amber-chip');
    expect(chip).not.toContain('--color-line-input');
    expect(chip).not.toContain('bg-red-bg');
  });

  it('is a red tint above the limit and lists the agents over it in the tooltip', () => {
    const html = render({ max: 3, limit: 2, over: [{ name: 'claude-x', count: 3 }] });
    const chip = chipOf(html);
    expect(chip).toContain('>3 / 2<');
    expect(chip).toContain('data-wip="over"');
    expect(chip).toContain('bg-red-bg');
    expect(chip).toContain('data-tip="Over the WIP limit (2 per agent):\nclaude-x: 3 / 2"');
    expect(html).toContain('>5</span>');
  });
});

describe('KanbanColumn hide button', () => {
  it('shows an eye-off button only when the board can hide columns', () => {
    const off = renderStatic(
      <KanbanColumn status="done" ids={[]} count={1} highlight={false} disabled={false}>
        {null}
      </KanbanColumn>,
    );
    expect(off).not.toContain('Hide Done column');
    const on = renderStatic(
      <KanbanColumn status="done" ids={[]} count={1} highlight={false} disabled={false} onHide={() => {}}>
        {null}
      </KanbanColumn>,
    );
    expect(on).toContain('aria-label="Hide Done column"');
  });
});
