import type { ThroughputWeek } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { CreatedVsCompletedChart } from './CreatedVsCompletedChart';

const buckets: ThroughputWeek[] = [
  { weekStart: '2026-09-28', created: 1, completed: 4, partial: false },
  { weekStart: '2026-10-05', created: 3, completed: 2, partial: true },
];

describe('CreatedVsCompletedChart', () => {
  it('draws created (solid accent) and completed (dashed green) with the numbers in the label', () => {
    const html = renderStatic(<CreatedVsCompletedChart buckets={buckets} />);
    expect(html).toContain('role="img"');
    expect(html).toContain('Created: 28 Sep 1, 5 Oct 3 (partial). Completed: 28 Sep 4, 5 Oct 2 (partial)');
    expect(html).toMatch(/<polyline data-series="created"[^>]*class="text-accent"/);
    expect(html).toMatch(/<polyline data-series="completed"[^>]*class="text-green"[^>]*stroke-dasharray="5 4"/);
  });

  it('has dash cues in the legend, not colour alone', () => {
    const legend = renderStatic(<CreatedVsCompletedChart buckets={buckets} />);
    const caption = legend.slice(legend.indexOf('<figcaption'));
    expect(caption.match(/<svg/g)).toHaveLength(2);
    expect(caption).toContain('stroke-dasharray="5 4"');
  });

  it('colours through theme tokens only and compact is shorter', () => {
    const html = renderStatic(<CreatedVsCompletedChart buckets={buckets} compact />);
    for (const m of html.matchAll(/\b(?:stroke|fill)="([^"]*)"/g)) expect(['currentColor', 'none']).toContain(m[1]);
    expect(html).toContain('viewBox="0 0 560 120"');
  });
});
