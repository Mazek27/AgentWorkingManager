import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TimeTravelScrubber, boardAtHref } from './TimeTravelScrubber';

describe('TimeTravelScrubber', () => {
  it('renders a slider over the window, starting at now, and a link to the board at that moment', () => {
    const from = Date.parse('2026-10-08T00:00:00.000Z');
    const to = Date.parse('2026-10-09T00:00:00.000Z');
    const html = renderStatic(<TimeTravelScrubber projectId="p1" fromMs={from} toMs={to} />);
    expect(html).toContain('aria-label="Moment"');
    expect(html).toContain(`min="${from}"`);
    expect(html).toContain(`max="${to}"`);
    expect(html).toContain(`value="${to}"`);
    expect(html).toContain('<strong>Now</strong>');
    expect(html).toContain(`href="${boardAtHref('p1', new Date(to).toISOString()).replace(/&/g, '&amp;')}"`);
  });

  it('boardAtHref puts the moment in ?at=', () => {
    expect(boardAtHref('p1', '2026-10-08T10:00:00.000Z')).toBe('/projects/p1?at=2026-10-08T10%3A00%3A00.000Z');
  });
});
