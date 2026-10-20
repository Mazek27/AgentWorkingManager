import { describe, expect, it } from 'vitest';
import { METRICS_CONTENT_TYPE, MetricsRegistry } from './registry.js';

describe('MetricsRegistry', () => {
  it('renders counter and gauge with HELP / TYPE', () => {
    const r = new MetricsRegistry();
    r.counter('c_total', 'A counter.').inc({ a: 'x' }, 2);
    r.gauge('g', 'A gauge.', () => 3);
    expect(r.render()).toBe(
      '# HELP c_total A counter.\n# TYPE c_total counter\nc_total{a="x"} 2\n# HELP g A gauge.\n# TYPE g gauge\ng 3\n',
    );
  });

  it('escapes label values', () => {
    const r = new MetricsRegistry();
    r.gauge('g', 'h', () => [{ value: 1, labels: { v: 'a\\b"c\nd' } }]);
    expect(r.render()).toContain('g{v="a\\\\b\\"c\\nd"} 1');
  });

  it('renders cumulative histogram buckets', () => {
    const r = new MetricsRegistry();
    const h = r.histogram('h_seconds', 'h', [0.1, 1]);
    h.observe(0.05, { m: 'GET' });
    h.observe(0.5, { m: 'GET' });
    h.observe(5, { m: 'GET' });
    const out = r.render();
    expect(out).toContain('# TYPE h_seconds histogram');
    expect(out).toContain('h_seconds_bucket{m="GET",le="0.1"} 1');
    expect(out).toContain('h_seconds_bucket{m="GET",le="1"} 2');
    expect(out).toContain('h_seconds_bucket{m="GET",le="+Inf"} 3');
    expect(out).toContain('h_seconds_sum{m="GET"} 5.55');
    expect(out).toContain('h_seconds_count{m="GET"} 3');
  });

  it('skips a metric whose collector throws', () => {
    const r = new MetricsRegistry();
    r.gauge('bad', 'h', () => {
      throw new Error('boom');
    });
    r.gauge('good', 'h', () => 1);
    const out = r.render();
    expect(out).not.toContain('bad');
    expect(out).toContain('good 1');
  });

  it('exports the content type', () => {
    expect(METRICS_CONTENT_TYPE).toBe('text/plain; version=0.0.4; charset=utf-8');
  });
});
