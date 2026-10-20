import { describe, expect, it } from 'vitest';
import { ONLINE } from '@/lib/browser/offline';
import { renderStatic } from '@/test/renderStatic';
import { OfflineBannerView } from './OfflineBanner';

const now = Date.parse('2026-10-12T12:00:00.000Z');

describe('OfflineBannerView', () => {
  it('renders nothing while online', () => {
    expect(renderStatic(<OfflineBannerView state={ONLINE} now={now} />)).toBe('');
  });

  it('shows the time of the cached data', () => {
    const html = renderStatic(
      <OfflineBannerView state={{ offline: true, since: '2026-10-12T11:00:00.000Z' }} now={now} />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('Offline');
    expect(html).toContain('data from');
    expect(html).toContain('dateTime="2026-10-12T11:00:00.000Z"');
  });

  it('says the server cannot be reached without a cached copy', () => {
    const html = renderStatic(<OfflineBannerView state={{ offline: true, since: null }} now={now} />);
    expect(html).toContain('the server cannot be reached');
  });
});
