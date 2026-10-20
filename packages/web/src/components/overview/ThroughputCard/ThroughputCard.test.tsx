import type { ThroughputDay } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ThroughputCard } from './ThroughputCard';

const counts = [0, 1, 0, 3, 2, 0, 1];
const days: ThroughputDay[] = counts.map((completed, i) => ({
  date: `2026-10-${String(8 + i).padStart(2, '0')}`,
  completed,
  partial: i === 6,
}));

describe('overview ThroughputCard', () => {
  it('shows 7 bars, weekday labels and the total', () => {
    const html = renderToStaticMarkup(<ThroughputCard days={days} />);
    expect(html).toContain('Throughput');
    expect(html).toContain('Tasks done per day, last 7 days');
    expect(html.match(/<li /g)).toHaveLength(7);
    expect(html).toContain('bg-green');
    expect(html).toContain('>Thu<');
    expect(html).toContain('>Wed<');
    expect(html).toContain('Sun 2026-10-11: 3 done');
    expect(html).toContain('tabular-nums">7</b>');
    expect(html).toContain('done in the last 7 days');
    expect(html).not.toContain('this week');
  });

  it('has an empty state when absent or all zero', () => {
    for (const d of [undefined, days.map((x) => ({ ...x, completed: 0 }))]) {
      const html = renderToStaticMarkup(<ThroughputCard days={d} />);
      expect(html).toContain('No tasks done in the last 7 days');
      expect(html).not.toContain('<li ');
      expect(html).not.toContain('tabular-nums">');
    }
  });
});
