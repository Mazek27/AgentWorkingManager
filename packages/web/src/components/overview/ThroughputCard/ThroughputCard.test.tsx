import type { ThroughputWeek } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ThroughputCard } from './ThroughputCard';

const week = (weekStart: string, created: number, completed: number): ThroughputWeek => ({ weekStart, created, completed, partial: false });

describe('overview ThroughputCard', () => {
  it('shows the chart and the totals', () => {
    const html = renderToStaticMarkup(<ThroughputCard buckets={[week('2026-10-05', 3, 1), week('2026-10-12', 2, 4)]} />);
    expect(html).toContain('Throughput');
    expect(html).toContain('<svg');
    expect(html).toContain('Tasks created and completed per week');
    expect(html).toContain('tabular-nums">4</b>');
    expect(html).toContain('done this week');
  });

  it('has an empty state', () => {
    const html = renderToStaticMarkup(<ThroughputCard buckets={[week('2026-10-05', 0, 0)]} />);
    expect(html).toContain('No tasks created or completed in 8 weeks');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('done this week');
  });
});
