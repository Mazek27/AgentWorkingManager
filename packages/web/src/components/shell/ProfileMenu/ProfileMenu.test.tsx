import type { AuthMe } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProfileMenu } from './ProfileMenu';

const me = {
  user: {
    id: 'u1',
    name: 'Ola Nowak',
    role: 'admin',
    isBootstrap: false,
    createdAt: '',
    lastSeenAt: null,
    deactivatedAt: null,
    email: null,
  },
  authRequired: true,
  canManageUsers: false,
  canInvite: false,
} as AuthMe;

describe('ProfileMenu', () => {
  it('renders a menu trigger with initials, name and role', () => {
    const html = renderStatic(<ProfileMenu me={me} onSignOut={() => {}} />);
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-label="Account menu for Ola Nowak"');
    expect(html).toContain('>ON<');
    expect(html).toContain('Ola Nowak');
  });

  it('shows the setup progress in the trigger while steps remain', () => {
    expect(renderStatic(<ProfileMenu me={me} onSignOut={() => {}} />)).toContain('setup 0/2');
  });
});
