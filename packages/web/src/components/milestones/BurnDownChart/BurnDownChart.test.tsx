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

  it('draws a 30 minute x axis from the intraday buckets', () => {
    const at = (h: number, m: number) => `2026-10-01T${String(h).padStart(2, '0')}:${m === 0 ? '00' : '30'}:00.000Z`;
    const points = [];
    for (let h = 9; h < 12; h++)
      for (const m of [0, 30]) points.push({ at: at(h, m), total: 2, open: h < 10 ? 2 : 1, done: h < 10 ? 0 : 1 });
    const html = renderStatic(
      <BurnDownChart
        forecast={forecast({
          dueDate: '2026-10-01',
          etaDate: null,
          intraday: { stepMinutes: 30, points, ideal: null, to: '2026-10-01T12:00:00.000Z' },
        })}
      />,
    );
    // 09:00 .. 12:00 = 7 ticks, every one drawn, labelled at least on the hour
    expect(html.match(/data-tick="x"/g)).toHaveLength(7);
    expect(html).toContain('>09:00<');
    expect(html).toContain('>10:30<');
    expect(html).toContain('UTC, 30 min');
  });
});
