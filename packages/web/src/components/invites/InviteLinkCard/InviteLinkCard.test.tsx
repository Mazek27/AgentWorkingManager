import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { InviteLinkCard } from './InviteLinkCard';

describe('InviteLinkCard', () => {
  it('shows the link and Copy / Done', () => {
    const html = renderStatic(<InviteLinkCard url="http://x/invite/abc" emailed={false} onDismiss={() => {}} />);
    expect(html).toContain('http://x/invite/abc');
    expect(html).toContain('Copy');
    expect(html).toContain('Done');
    expect(html).not.toContain('Sent to');
  });

  it('mentions the e-mail when it was sent', () => {
    const html = renderStatic(<InviteLinkCard url="http://x/invite/abc" emailed email="a@b.co" onDismiss={() => {}} />);
    expect(html).toContain('Sent to a@b.co');
  });

  it('shows why the e-mail failed', () => {
    const html = renderStatic(
      <InviteLinkCard
        url="http://x/invite/abc"
        emailed={false}
        emailError="Invalid email address"
        email="a@b.co"
        onDismiss={() => {}}
      />,
    );
    expect(html).toContain('E-mail failed: Invalid email address');
    expect(html).not.toContain('Sent to');
  });
});
