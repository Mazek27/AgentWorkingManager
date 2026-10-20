import type { InvitePreview } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { InviteAcceptView } from './InviteAcceptForm';

const preview = (extra: Partial<InvitePreview> = {}): InvitePreview => ({
  status: 'pending',
  role: 'member',
  invitedBy: 'Karol',
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  projects: [{ name: 'Alpha' }, { name: 'Beta' }],
  email: null,
  ...extra,
});

describe('InviteAcceptView', () => {
  it('pending: inviter, role, projects and the name form', () => {
    const html = renderStatic(<InviteAcceptView preview={preview()} onAccept={() => {}} />);
    expect(html).toContain('invited');
    expect(html).toContain('Karol invited you to Alpha, Beta as a member.');
    expect(html).toContain('pending');
    expect(html).toContain('Member');
    expect(html).toContain('aria-label="Your name"');
    expect(html).toContain('aria-describedby="invite-name-rule"');
    expect(html).toContain('id="invite-name-rule"');
    expect(html).toContain('Accept invite');
    expect(html).toContain('Signing in creates a user token stored in this browser.');
  });

  it('expiry reads as a future time, not "just now"', () => {
    const expiresAt = new Date(Date.now() + 3 * 86_400_000 + 3_600_000).toISOString();
    const html = renderStatic(<InviteAcceptView preview={preview({ expiresAt })} onAccept={() => {}} />);
    expect(html).toContain('>in 3 days</time>');
    expect(html).not.toContain('just now');
  });

  it('accepted: shows the personal login link and Open the board', () => {
    const html = renderStatic(
      <InviteAcceptView preview={preview()} loginUrl="http://x/#token=abc" onAccept={() => {}} />,
    );
    expect(html).toContain('http://x/#token=abc');
    expect(html).toContain('Open the board');
    expect(html).toContain('Shown only now');
    expect(html).not.toContain('aria-label="Your name"');
  });

  it('dead status names the inviter', () => {
    const html = renderStatic(<InviteAcceptView preview={preview({ status: 'expired' })} onAccept={() => {}} />);
    expect(html).toContain('Ask Karol for a new link');
  });

  it.each([
    ['expired', 'has expired'],
    ['accepted', 'already used'],
    ['revoked', 'was revoked'],
  ] as const)('%s: message, no form', (status, text) => {
    const html = renderStatic(<InviteAcceptView preview={preview({ status })} onAccept={() => {}} />);
    expect(html).toContain('This invite link is not valid.');
    expect(html).toContain(text);
    expect(html).not.toContain('aria-label="Your name"');
  });
});
