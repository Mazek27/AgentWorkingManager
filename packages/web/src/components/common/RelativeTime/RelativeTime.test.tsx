import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { absoluteTime, compactAgo, shortAgo, timeAgo } from '@/lib/format';
import { RelativeTime } from './RelativeTime';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const ISO = '2026-10-08T11:55:00Z';

describe('RelativeTime', () => {
  it('renders <time dateTime> with the relative text and the absolute time as tooltip', () => {
    const html = renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} className="text-xs text-muted" />);
    expect(html).toMatch(/^<time/);
    expect(html).toContain(`dateTime="${ISO}"`);
    expect(html).toContain('class="text-xs text-muted"');
    expect(html).toContain(`data-tip="${absoluteTime(ISO)}"`);
    expect(html).toContain(`>${timeAgo(ISO, NOW)}</time>`);
    expect(html).not.toContain('title=');
  });

  it('formats: short / compact / until', () => {
    expect(renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} format="short" />)).toContain(
      `>${shortAgo(ISO, NOW)}<`,
    );
    expect(renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} format="compact" />)).toContain(
      `>${compactAgo(ISO, NOW)}<`,
    );
    expect(renderToStaticMarkup(<RelativeTime iso="2026-10-14T12:00:00Z" now={NOW} format="until" />)).toContain(
      '>in 6 days<',
    );
  });

  it('tooltip=false drops it; a string replaces its text', () => {
    expect(renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} tooltip={false} />)).not.toContain('data-tip');
    expect(renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} tooltip="Last heartbeat" />)).toContain(
      'data-tip="Last heartbeat"',
    );
  });

  it('renders no empty class attribute without a className', () => {
    expect(renderToStaticMarkup(<RelativeTime iso={ISO} now={NOW} />)).not.toContain('class=');
  });
});
