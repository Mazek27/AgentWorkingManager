import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AccountFooter } from './AccountFooter';

describe('AccountFooter', () => {
  it('is a profile menu trigger with the name, role and initials', () => {
    const html = renderStatic(
      <AccountFooter
        me={{
          user: {
            id: 'u1',
            name: 'Ola',
            role: 'viewer',
            isBootstrap: false,
            createdAt: '',
            lastSeenAt: null,
            deactivatedAt: null,
            email: null,
          },
          authRequired: true,
          canManageUsers: false,
          canInvite: false,
        }}
        onSignOut={() => {}}
      />,
    );
    expect(html).toContain('Ola');
    expect(html).toContain('Viewer');
    expect(html).toContain('aria-label="Account menu for Ola"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/>OL<\/span>/);
    // The panel (Notifications, Sign out) is portalled and closed.
    expect(html).not.toContain('Sign out');
  });

  it('renders nothing when anonymous', () => {
    expect(
      renderStatic(
        <AccountFooter
          me={{ user: null, authRequired: false, canManageUsers: true, canInvite: false }}
          onSignOut={() => {}}
        />,
      ),
    ).toBe('');
  });
});
