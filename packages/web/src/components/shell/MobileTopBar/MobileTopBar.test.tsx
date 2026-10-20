import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MobileTopBar } from './MobileTopBar';

const render = (inboxCount: number) =>
  renderStatic(<MobileTopBar inboxCount={inboxCount} open={false} onToggle={() => {}} />);

describe('MobileTopBar', () => {
  it('shows the Inbox as the solid purple Counter, hidden at 0', () => {
    expect(render(0)).not.toContain('h-[18px]');
    const html = render(4);
    expect(html).toContain('bg-purple text-white');
    expect(html).toContain('font-bold');
    expect(html).toContain('>4<');
    expect(html).toContain('data-tip="4 open items"');
  });
});
