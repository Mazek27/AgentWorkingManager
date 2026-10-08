import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { chipTone, pillOutline, segTab } from '../../lib/ui';
import { DodChip } from '../DodChip';
import { LiveDot } from '../LiveDot';
import { StatusBadge } from '../StatusBadge';
import { Chip } from './Chip';
import { Dot } from './Dot';
import { Keycap } from './Keycap';
import { OutlinePill } from './OutlinePill';
import { SegmentedControl, segmentedNextIndex } from './SegmentedControl';
import { StatTile } from './StatTile';
import { StatusStackBar, stackWidths } from './StatusStackBar';

const classesOf = (html: string): string[] => [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1]!);

describe('SegmentedControl', () => {
  const options = [
    { id: 'open', label: 'Open · 3' },
    { id: 'answered', label: 'Answered' },
  ] as const;

  it('is a tablist whose active tab is aria-selected and in the tab order', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl options={options} value="answered" onChange={() => {}} aria-label="Questions" />,
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Questions"');
    const tabs = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toContain('aria-selected="false"');
    expect(tabs[0]).toContain('tabindex="-1"');
    expect(tabs[1]).toContain('aria-selected="true"');
    expect(tabs[1]).toContain('tabindex="0"');
    expect(tabs[1]).toContain('role="tab"');
  });

  it('arrow keys move to the neighbour tab (wrapping), Home / End to the ends, other keys do nothing', () => {
    expect(segmentedNextIndex(0, 3, 'ArrowRight')).toBe(1);
    expect(segmentedNextIndex(2, 3, 'ArrowRight')).toBe(0);
    expect(segmentedNextIndex(0, 3, 'ArrowLeft')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'ArrowDown')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'ArrowUp')).toBe(0);
    expect(segmentedNextIndex(1, 3, 'Home')).toBe(0);
    expect(segmentedNextIndex(1, 3, 'End')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'Enter')).toBeNull();
    expect(segmentedNextIndex(0, 0, 'ArrowRight')).toBeNull();
  });

  it('styles the active tab as a white surface with weight 600 and the rest as plain text', () => {
    expect(segTab(true)).toContain('bg-surface');
    expect(segTab(true)).toContain('font-semibold');
    expect(segTab(false)).not.toContain('bg-surface');
    expect(segTab(false)).toContain('text-fg-body');
  });
});

describe('Chip', () => {
  it('maps tones to token classes', () => {
    expect(chipTone('neutral')).toBe('bg-chip text-fg-body');
    expect(chipTone('accent')).toBe('bg-accent-chip text-accent-text');
    expect(chipTone('purple')).toBe('bg-purple-chip text-purple-text');
    expect(chipTone('purple-solid')).toBe('bg-purple text-white');
    expect(chipTone('amber')).toBe('bg-amber-chip text-amber-text');
    expect(chipTone('green')).toBe('bg-green-chip text-green-text');
    expect(chipTone('red')).toBe('bg-red-bg text-red-text');
  });

  it('renders a pill with the tone classes; semantic = weight 600, mono = id chip', () => {
    const plain = renderToStaticMarkup(<Chip tone="amber">agent idle</Chip>);
    expect(plain).toContain('rounded-full');
    expect(plain).toContain('bg-amber-chip text-amber-text');
    expect(plain).not.toContain('font-semibold');
    expect(plain).not.toContain('font-mono');

    const semantic = renderToStaticMarkup(
      <Chip tone="purple" semantic>
        needs input
      </Chip>,
    );
    expect(semantic).toContain('font-semibold');

    const id = renderToStaticMarkup(<Chip mono>#142</Chip>);
    expect(id).toContain('font-mono');
    expect(id).toContain('text-[11px]');
    expect(id).toContain('bg-chip');
  });

  it('StatusBadge is a semantic chip in the status tone', () => {
    expect(renderToStaticMarkup(<StatusBadge status="in_progress" />)).toContain('bg-accent-chip text-accent-text');
    expect(renderToStaticMarkup(<StatusBadge status="blocked" />)).toContain('bg-amber-chip');
    expect(renderToStaticMarkup(<StatusBadge status="done" />)).toContain('bg-green-chip');
    const todo = renderToStaticMarkup(<StatusBadge status="todo" />);
    expect(todo).toContain('bg-chip');
    expect(todo).toContain('font-semibold');
    expect(todo).toContain('To do');
  });
});

describe('StatusStackBar', () => {
  it('segment widths sum to 100% and follow the todo / in progress / blocked / done order', () => {
    const w = stackWidths({ todo: 1, in_progress: 1, blocked: 1, done: 0 });
    expect(w.todo + w.in_progress + w.blocked + w.done).toBeCloseTo(100, 6);
    expect(w.done).toBe(0);
    const html = renderToStaticMarkup(<StatusStackBar values={{ todo: 3, in_progress: 2, blocked: 1, done: 2 }} palette="projects" />);
    const widths = [...html.matchAll(/width:([\d.]+)%/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(4);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 6);
    const order = [...html.matchAll(/data-status="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['todo', 'in_progress', 'blocked', 'done']);
  });

  it('uses the palette colours and skips empty segments', () => {
    const projects = renderToStaticMarkup(<StatusStackBar values={{ todo: 1, in_progress: 0, blocked: 1, done: 1 }} palette="projects" />);
    expect(projects).toContain('bg-col-todo');
    expect(projects).toContain('bg-amber"');
    expect(projects).not.toContain('data-status="in_progress"');
    const metrics = renderToStaticMarkup(<StatusStackBar values={{ todo: 1, in_progress: 1, blocked: 1, done: 1 }} palette="metrics" size="lg" />);
    expect(metrics).toContain('bg-dot-idle');
    expect(metrics).toContain('bg-amber-bar');
    expect(metrics).toContain('h-3.5');
  });

  it('renders an empty track when everything is zero', () => {
    const html = renderToStaticMarkup(<StatusStackBar values={{ todo: 0, in_progress: 0, blocked: 0, done: 0 }} palette="projects" />);
    expect(html).toContain('bg-line');
    expect(html).not.toContain('data-status');
    expect(stackWidths({ todo: 0, in_progress: 0, blocked: 0, done: 0 })).toEqual({ todo: 0, in_progress: 0, blocked: 0, done: 0 });
  });
});

describe('OutlinePill', () => {
  it('mirrors active in aria-pressed and switches to the purple tone', () => {
    const off = renderToStaticMarkup(<OutlinePill>Show archived</OutlinePill>);
    expect(off).toContain('aria-pressed="false"');
    expect(off).toContain('rounded-full');
    expect(off).toContain('border-line-input');
    const on = renderToStaticMarkup(
      <OutlinePill active tone="purple">
        Needs input 2
      </OutlinePill>,
    );
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('border-purple-border');
    expect(on).toContain('text-purple-text');
    expect(pillOutline(true)).toContain('bg-primary-btn');
  });
});

describe('Dot / LiveDot', () => {
  it('idle is grey by default and amber with emphasis; stale red; waiting purple; live pulses green', () => {
    expect(renderToStaticMarkup(<LiveDot state="idle" />)).toContain('bg-dot-idle');
    expect(renderToStaticMarkup(<LiveDot state="idle" emphasis />)).toContain('bg-amber');
    expect(renderToStaticMarkup(<LiveDot state="stale" />)).toContain('bg-red');
    expect(renderToStaticMarkup(<LiveDot state="waiting" />)).toContain('bg-purple');
    const live = renderToStaticMarkup(<LiveDot state="live" />);
    expect(live).toContain('animate-ping');
    expect(live).toContain('bg-green');
  });

  it('renders the column square variant', () => {
    const html = renderToStaticMarkup(<Dot tone="todo" square />);
    expect(html).toContain('size-2.5');
    expect(html).toContain('rounded-[3px]');
    expect(html).toContain('bg-col-todo');
    expect(html).toContain('aria-hidden="true"');
  });
});

describe('DodChip', () => {
  it('is green "DoD checked" when every item is confirmed, amber with the count otherwise, nothing without a check', () => {
    const checked = { checkedAt: '2026-10-08T00:00:00.000Z', items: [{ id: 'a', text: 'tests', confirmed: true }] };
    const partial = { checkedAt: '2026-10-08T00:00:00.000Z', items: [{ id: 'a', text: 'tests', confirmed: true }, { id: 'b', text: 'docs', confirmed: false }] };
    const ok = renderToStaticMarkup(<DodChip check={checked as never} />);
    expect(ok).toContain('DoD checked');
    expect(ok).toContain('bg-green-chip');
    const missing = renderToStaticMarkup(<DodChip check={partial as never} />);
    expect(missing).toContain('DoD 1/2');
    expect(missing).toContain('bg-amber-chip');
    expect(missing).toContain('docs');
    expect(renderToStaticMarkup(<DodChip check={null} />)).toBe('');
  });
});

describe('Keycap / StatTile', () => {
  it('keycap is a mono kbd; selected uses the purple option border', () => {
    const html = renderToStaticMarkup(<Keycap>1</Keycap>);
    expect(html).toMatch(/^<kbd/);
    expect(html).toContain('font-mono');
    expect(html).toContain('rounded-key');
    expect(renderToStaticMarkup(<Keycap selected>2</Keycap>)).toContain('border-purple-option');
  });

  it('stat tile renders a value and label; a `to` makes it a link; purple tone is the panel', () => {
    const plain = renderToStaticMarkup(<StatTile value={3} label="in progress" tone="accent" />);
    expect(plain).toContain('text-[28px]');
    expect(plain).toContain('text-accent-text');
    expect(plain).not.toContain('<a ');
    const link = renderToStaticMarkup(
      <MemoryRouter>
        <StatTile value={2} label="need your input" tone="purple" to="/inbox" />
      </MemoryRouter>,
    );
    expect(link).toContain('href="/inbox"');
    expect(link).toContain('bg-purple-panel');
    expect(link).toContain('text-purple-deep');
    expect(classesOf(link)[0]).toContain('rounded-card');
  });
});
