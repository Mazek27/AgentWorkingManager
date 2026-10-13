import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AccountFooter } from './AccountFooter';

describe('AccountFooter', () => {
  it('names the signed-in user with the role and a Sign out button', () => {
    const html = renderStatic(
      <AccountFooter
        me={{
          user: { id: 'u1', name: 'Ola', role: 'viewer', isBootstrap: false, createdAt: '', lastSeenAt: null, deactivatedAt: null, email: null },
          authRequired: true,
          canManageUsers: false,
          canInvite: false,
        }}
        onSignOut={() => {}}
      />,
    );
    expect(html).toContain('Ola');
    expect(html).toContain('Viewer');
    expect(html).toContain('Sign out');
    expect(html).toMatch(/<a[^>]*href="\/settings\/notifications"[^>]*>Notifications<\/a>/);
    expect(html).toMatch(/<p class="truncate">Signed in as <b class="font-semibold text-fg">Ola<\/b>/);
    expect(html).toMatch(/class="text-accent-text[^"]*"[^>]*>Notifications</);
  });

  it('renders nothing when anonymous', () => {
    expect(renderStatic(<AccountFooter me={{ user: null, authRequired: false, canManageUsers: true, canInvite: false }} onSignOut={() => {}} />)).toBe('');
  });
});
