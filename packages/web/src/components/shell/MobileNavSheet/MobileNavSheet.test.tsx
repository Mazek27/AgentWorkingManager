import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MobileNavSheet } from './MobileNavSheet';

const props = { projects: [], inboxCount: 0, liveCount: 0, status: 'open' as const, onOpenChange: () => {} };

describe('MobileNavSheet', () => {
  it('renders nothing while closed (the open sheet is a Radix portal, not part of static markup)', () => {
    const html = renderStatic(<MobileNavSheet open={false} {...props} />);
    expect(html).toBe('');
  });
});
