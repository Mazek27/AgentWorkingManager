import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NowLine } from './NowLine';

describe('NowLine', () => {
  it('draws the red line at the position of now', () => {
    const html = renderStatic(<NowLine win={{ fromMs: 0, toMs: 1000, nowMs: 250 }} />);
    expect(html).toContain('bg-red');
    expect(html).toContain('left:25%');
    expect(html).toContain('aria-hidden="true"');
  });

  it('renders nothing when now is outside the window', () => {
    expect(renderStatic(<NowLine win={{ fromMs: 0, toMs: 1000, nowMs: 2000 }} />)).toBe('');
    expect(renderStatic(<NowLine win={{ fromMs: 100, toMs: 1000, nowMs: 50 }} />)).toBe('');
  });
});
