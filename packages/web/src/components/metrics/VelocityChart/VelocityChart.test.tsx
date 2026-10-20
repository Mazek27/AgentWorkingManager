import type { ThroughputWeek } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { VelocityChart } from './VelocityChart';

const buckets: ThroughputWeek[] = [
  { weekStart: '2026-09-28', created: 1, completed: 4, partial: false },
  { weekStart: '2026-10-05', created: 2, completed: 2, partial: true },
];

describe('VelocityChart', () => {
  it('draws a bar per week and the dashed average, with the numbers in the label', () => {
    const html = renderStatic(<VelocityChart buckets={buckets} />);
    expect(html).toContain('role="img"');
    expect(html).toContain('28 Sep 4, 5 Oct 2 (partial)');
    expect(html.match(/data-bar=/g)).toHaveLength(2);
    expect(html).toContain('data-series="average"');
    expect(html).toContain('stroke-dasharray="5 4"');
  });

  it('marks the partial week (lighter, dashed outline) and says so in the legend', () => {
    const html = renderStatic(<VelocityChart buckets={buckets} />);
    expect(html).toMatch(/data-partial="true"[^>]*fill-opacity="0.35"/);
    expect(html).toContain('Current week (so far)');
  });

  it('colours through theme tokens only', () => {
    const html = renderStatic(<VelocityChart buckets={buckets} />);
    for (const m of html.matchAll(/\b(?:stroke|fill)="([^"]*)"/g)) expect(['currentColor', 'none']).toContain(m[1]);
    expect(html).toContain('text-green');
    expect(html).toContain('text-accent');
  });

  it('plain: bars and W<isoWeek> labels only, no legend or average line', () => {
    const html = renderStatic(<VelocityChart buckets={buckets} plain />);
    expect(html.match(/data-bar=/g)).toHaveLength(2);
    expect(html).toContain('W40');
    expect(html).toContain('W41');
    expect(html).toContain('h-[70px]');
    expect(html).not.toContain('data-series="average"');
    expect(html).not.toContain('4-week average');
    expect(html).not.toContain('<figcaption');
  });

  it('compact is shorter', () => {
    const full = renderStatic(<VelocityChart buckets={buckets} />);
    const compact = renderStatic(<VelocityChart buckets={buckets} compact />);
    expect(full).toContain('viewBox="0 0 560 190"');
    expect(compact).toContain('viewBox="0 0 560 120"');
  });
});
