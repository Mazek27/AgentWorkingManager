import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TimeTravelScrubber, boardAtHref } from './TimeTravelScrubber';

describe('TimeTravelScrubber', () => {
  it('renders eyebrow, stepper, slider over the window starting at now, Restore and the board link', () => {
    const from = Date.parse('2026-10-08T00:00:00.000Z');
    const to = Date.parse('2026-10-09T00:00:00.000Z');
    const html = renderStatic(<TimeTravelScrubber projectId="p1" fromMs={from} toMs={to} />);
    expect(html).toContain('Time travel');
    expect(html).toContain('aria-label="Earlier"');
    expect(html).toContain('aria-label="Later"');
    expect(html).toContain('>Now<');
    expect(html).toContain('aria-label="Moment"');
    expect(html).toContain(`min="${from}"`);
    expect(html).toContain(`max="${to}"`);
    expect(html).toContain(`value="${to}"`);
    expect(html).toContain('Drag the scrubber to see the board as it was');
    expect(html).toContain(`href="${boardAtHref('p1', new Date(to).toISOString()).replace(/&/g, '&amp;')}"`);
  });

  it('disables Restore this board without a preview, with a tip', () => {
    const html = renderStatic(<TimeTravelScrubber projectId="p1" fromMs={0} toMs={3_600_000} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Restore this board<\/button>/);
    expect(html).toContain('data-tip="Pick an earlier moment"');
  });

  it('boardAtHref puts the moment in ?at=', () => {
    expect(boardAtHref('p1', '2026-10-08T10:00:00.000Z')).toBe('/projects/p1?at=2026-10-08T10%3A00%3A00.000Z');
  });
});
