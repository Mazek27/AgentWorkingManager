import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MetricsTiles } from './MetricsTiles';

const H = 3_600_000;
const totals = (medianMs: number | null, avgMs: number | null) => ({
  statusMs: { todo: 0, in_progress: 0, in_review: 0, blocked: 0, done: 0 },
  tasksCompleted: 9,
  subtasksCompleted: 40,
  cycleMs: { count: medianMs === null ? 0 : 3, medianMs, avgMs },
  taskCount: 12,
});

describe('MetricsTiles', () => {
  it('shows the completed counts and the median / average cycle', () => {
    const html = renderToStaticMarkup(<MetricsTiles totals={totals(2 * H, 3 * H + 30 * 60_000)} />);
    expect(html).toContain('Tasks completed');
    expect(html).toContain('>9<');
    expect(html).toContain('>40<');
    expect(html).toContain('Median cycle');
    expect(html).toContain('2h 00m');
    expect(html).toContain('3h 30m');
  });

  it('shows an en dash without a completed cycle', () => {
    const html = renderToStaticMarkup(<MetricsTiles totals={totals(null, null)} />);
    expect(html.match(/–/g)).toHaveLength(2);
  });
});
