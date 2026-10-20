import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MetricsTiles } from './MetricsTiles';

const DAY = 86_400_000;
const totals = (medianMs: number | null) => ({
  statusMs: { todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0 },
  tasksCompleted: 9,
  subtasksCompleted: 40,
  cycleMs: { count: medianMs === null ? 0 : 3, medianMs, avgMs: medianMs },
  taskCount: 12,
});
const week = (completed: number, partial = false) => ({ weekStart: '2026-01-05', created: 0, completed, partial });
const group = (count: number, buckets: number[]) => ({
  key: null,
  name: 'All',
  count,
  medianRatio: 1,
  estimateMinutes: 0,
  actualMinutes: 0,
  buckets,
});
const render = (
  medianMs: number | null,
  buckets: ReturnType<typeof week>[],
  total: ReturnType<typeof group>,
  extra: Record<string, unknown> = {},
) =>
  renderToStaticMarkup(
    <MetricsTiles
      totals={{ ...totals(medianMs), ...extra }}
      throughput={{ weeks: buckets.length, buckets }}
      estimates={{ total, templates: [], agents: [] }}
    />,
  );

describe('MetricsTiles', () => {
  it('shows the five KPIs', () => {
    const html = render(2.1 * DAY, [week(4), week(5), week(9, true)], group(4, [0, 1, 3, 0, 0]));
    expect(html).toContain('>4.5<');
    expect(html).toContain('done / week');
    expect(html).toContain('>2.1d<');
    expect(html).toContain('cycle time');
    expect(html).toContain('lead time');
    expect(html).toContain('WIP');
    expect(html).toContain('>75%<');
    expect(html).toContain('estimate accuracy');
  });

  it('shows the median lead time and the WIP count', () => {
    const html = render(2.1 * DAY, [week(4)], group(4, [0, 1, 3, 0, 0]), {
      leadMs: { count: 3, medianMs: 3.5 * DAY, avgMs: 4 * DAY },
      wip: 6,
    });
    expect(html).toContain('>3.5d<');
    expect(html).toContain('>6<');
  });

  it('shows en dashes without data (lead time and WIP when the server omits them)', () => {
    const html = render(null, [week(3, true)], group(0, [0, 0, 0, 0, 0]));
    expect(html.match(/>–</g)).toHaveLength(5);
  });
});
