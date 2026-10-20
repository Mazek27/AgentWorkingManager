import type { AuthMe } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { EmailAddressCard } from './EmailAddressCard';

const user = {
  id: 'u1',
  name: 'Ola',
  role: 'member',
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: null,
  deactivatedAt: null,
};
const me = (email: string | null) =>
  ({ user: { ...user, email }, authRequired: true, canManageUsers: false, canInvite: false }) as unknown as AuthMe;
const meta = (email: boolean) => ({
  name: 'awm',
  serverVersion: '1',
  protocolVersion: 1,
  features: { ws: true, email },
});

const render = (email: string | null, feature = true) =>
  renderStatic(<EmailAddressCard />, {
    data: [
      [keys.meta(), meta(feature)],
      [keys.me(), me(email)],
    ],
  });

describe('EmailAddressCard', () => {
  it('feature off: only the muted line, no controls', () => {
    const html = render('ola@example.com', false);
    expect(html).toContain('Email is not configured on this server');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('Send test mail');
  });

  it('shows the saved address with Save disabled (unchanged) and Send test mail enabled', () => {
    const html = render('ola@example.com');
    expect(html).toContain('aria-label="Your email address"');
    expect(html).toContain('value="ola@example.com"');
    const save = /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0] ?? '';
    expect(save).toContain('disabled=""');
    const test = /<button[^>]*>Send test mail<\/button>/.exec(html)?.[0] ?? '';
    expect(test).not.toContain('disabled=""');
    expect(html).not.toContain('Test mail queued');
  });

  it('no saved address: Send test mail is disabled', () => {
    const html = render(null);
    const test = /<button[^>]*>Send test mail<\/button>/.exec(html)?.[0] ?? '';
    expect(test).toContain('disabled=""');
  });
});
