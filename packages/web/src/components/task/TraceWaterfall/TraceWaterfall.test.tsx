import type { TaskTrace, TraceNode } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TraceWaterfall, TraceWaterfallView } from './TraceWaterfall';

const T0 = Date.parse('2026-11-03T10:00:00.000Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const effort = (model: string | null, over = {}) => ({
  seconds: 60,
  inputTokens: 12_000,
  outputTokens: 3400,
  cacheReadTokens: 900,
  model,
  costUsd: 0.1234 as number | null,
  ...over,
});
const node = (id: string, s: number, e: number | null, over: Partial<TraceNode> = {}): TraceNode => ({
  id,
  kind: 'step',
  title: `Step ${id}`,
  status: e === null ? 'in_progress' : 'done',
  taskKey: null,
  agentName: 'main',
  start: at(s),
  end: e === null ? null : at(e),
  effort: null,
  children: [],
  ...over,
});
const trace = (nodes: TraceNode[], nowMin = 60): TaskTrace => ({ taskId: 't1', now: at(nowMin), nodes });
const render = (t: TaskTrace, nowMin = 60) =>
  renderStatic(<TraceWaterfallView trace={t} nowMs={T0 + nowMin * 60_000} />);

describe('TraceWaterfallView', () => {
  it('draws a bar per step with a width proportional to its duration', () => {
    const html = render(trace([node('a', 0, 10), node('b', 10, 40)], 40), 40);
    expect(html).toContain('data-bar="a"');
    expect(html).toContain('left:0%;width:25%');
    expect(html).toContain('width:75%');
  });

  it('shows tokens, cost, model colour and full numbers in the tip', () => {
    const html = render(trace([node('a', 0, 10, { effort: effort('claude-opus-4-5') }), node('b', 10, 12)]), 40);
    expect(html).toContain('12k in');
    expect(html).toContain('3.4k out');
    expect(html).toContain('$0.1234');
    expect(html).toContain('bg-opus-chip');
    expect(html).toContain('Tokens: 12,000 in');
    expect(html).toContain('Model: claude-opus-4-5');
    expect(html).not.toContain(' title=');
  });

  it('marks the slowest step', () => {
    const html = render(trace([node('a', 0, 10), node('b', 10, 40)], 40), 40);
    expect(html).toContain('slowest');
    expect(html).toContain('data-bar="b"');
    expect(html.match(/ring-amber/g)?.length).toBeGreaterThan(0);
  });

  it('draws the now line and an open bar up to now only while a step runs', () => {
    const running = render(trace([node('a', 0, 10), node('b', 20, null)]), 40);
    expect(running).toContain('data-now-line');
    // the label sits left of the line, inside the plot (the line is at the right edge of the clipped card)
    expect(running).toMatch(/right-full[^"]*">now</);
    expect(running).toContain('data-open="true"');
    expect(render(trace([node('a', 0, 10)]), 40)).not.toContain('data-now-line');
  });

  it('folds subagent steps under their parent with a trigger', () => {
    const parent = node('p', 0, 30, { children: [node('s', 5, 10, { agentName: 'main/sub-1' })] });
    const html = render(trace([parent]), 40);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('1 sub-step');
    expect(html).toContain('inert=""');
    expect(html).toContain('data-bar="s"');
  });

  it('renders child tasks with their key', () => {
    const html = render(trace([node('c', 0, 5, { kind: 'task', taskKey: 'AWM-7', title: 'Kid' })]), 40);
    expect(html).toContain('AWM-7');
    expect(html).toContain('Kid');
  });
});

describe('TraceWaterfall section', () => {
  it('renders the Trace section from the query data', () => {
    const html = renderStatic(<TraceWaterfall taskId="t1" />, {
      data: [[keys.taskTrace('t1'), trace([node('a', 0, 10)], 20)]],
    });
    expect(html).toContain('id="trace-heading"');
    expect(html).toContain('Trace');
    expect(html).toContain('data-bar="a"');
  });

  it('is hidden without timed steps and while loading', () => {
    expect(renderStatic(<TraceWaterfall taskId="t1" />, { data: [[keys.taskTrace('t1'), trace([])]] })).toBe('');
    expect(renderStatic(<TraceWaterfall taskId="t1" />)).toBe('');
  });
});
