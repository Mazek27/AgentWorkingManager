import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pillText, WorkingPill } from './WorkingPill';

describe('WorkingPill', () => {
  it('is a polite status with eight rays and the label', () => {
    const html = renderToStaticMarkup(<WorkingPill label="step 3/7: tests" />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html.match(/awm-ray/g)).toHaveLength(8);
    expect(html).toContain('step 3/7: tests');
    expect(html).toContain('truncate');
    expect(html).not.toContain('data-done');
  });
  it('done draws a check and shows the elapsed time', () => {
    const html = renderToStaticMarkup(<WorkingPill label="Done" done elapsedMs={65_000} />);
    expect(html).toContain('data-done');
    expect(html).toContain('awm-check');
    expect(html).not.toContain('awm-ray');
    expect(html).toContain('Done in 1m 05s');
  });
  it('sizes', () => {
    expect(renderToStaticMarkup(<WorkingPill label="x" size="sm" />)).toContain('data-size="sm"');
  });
  it('pillText', () => {
    expect(pillText('Working', false)).toBe('Working');
    expect(pillText('Done', true)).toBe('Done');
  });
});
