import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { GlobalTipsPage } from './GlobalTipsPage';

describe('GlobalTipsPage', () => {
  it('lists the cross-project reports under the Features tips heading', () => {
    const html = renderStatic(<GlobalTipsPage />, {
      data: [[keys.globalTips(14), { reports: [] }]],
    });
    expect(html).toContain('>Features tips</h1>');
    expect(html).toContain('No Features tips yet');
  });
});
