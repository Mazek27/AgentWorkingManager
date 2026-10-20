import { describe, expect, it } from 'vitest';
import { forecastFixture as forecast } from '@/test/forecastFixture';
import { renderStatic } from '@/test/renderStatic';
import { BurnDownChart } from './BurnDownChart';

describe('BurnDownChart', () => {
  it('draws the open line, the ideal line and the due / ETA markers with a descriptive label', () => {
    const html = renderStatic(<BurnDownChart forecast={forecast()} />);
    expect(html).toContain('role="img"');
    expect(html).toContain(
      'aria-label="Burn-down of v1: 1 open task, 3 days of data. ETA 2026-10-04 · due 2026-10-11"',
    );
    expect(html).toContain('data-series="open"');
    expect(html).toContain('data-series="ideal"');
    expect(html).toContain('data-marker="due"');
    expect(html).toContain('data-marker="eta"');
    expect(html).toContain('Due 2026-10-11');
    expect(html).toContain('ETA 2026-10-04');
  });

  it('has line swatches in the legend (dash cue for ideal / ETA), not colour alone', () => {
    const html = renderStatic(<BurnDownChart forecast={forecast()} />);
    const legend = html.slice(html.indexOf('<figcaption'));
    expect(legend.match(/<svg/g)).toHaveLength(4);
    expect(legend).toContain('stroke-dasharray="5 4"');
    expect(legend).toContain('stroke-dasharray="2 3"');
  });

  it('pluralises the open count', () => {
    expect(renderStatic(<BurnDownChart forecast={forecast({ open: 3 })} />)).toContain('3 open tasks');
  });

  it('colours through theme tokens only (no hard-coded colours)', () => {
    const html = renderStatic(<BurnDownChart forecast={forecast()} />);
    // No literal colour in any attribute: the only paint values are currentColor (or none), set by token classes.
    const paints = [...html.matchAll(/\b(?:stroke|fill)="([^"]*)"/g)].map((m) => m[1]);
    expect(paints.length).toBeGreaterThan(0);
    for (const paint of paints) expect(['currentColor', 'none']).toContain(paint);
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(html).toMatch(/<polyline data-series="open"[^>]*class="text-accent"/);
    expect(html).toMatch(/<line data-marker="due"[^>]*class="text-red"/);
  });

  it('omits the ideal line and markers without a due date, and flags an uncertain forecast', () => {
    const html = renderStatic(
      <BurnDownChart forecast={forecast({ dueDate: null, ideal: null, etaDate: null, uncertain: true })} />,
    );
    expect(html).not.toContain('data-series="ideal"');
    expect(html).not.toContain('data-marker=');
    expect(html).toContain('uncertain: less than 3 days of data');
  });
});
