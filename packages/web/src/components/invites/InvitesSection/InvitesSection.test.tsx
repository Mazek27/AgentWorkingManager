import type { AuthMe, Invite } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { InvitesSection } from './InvitesSection';

const owner = {
  id: 'u2',
  name: 'Ola',
  role: 'member',
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: null,
  deactivatedAt: null,
};
const invite = {
  id: 'i1',
  role: 'viewer',
  projectIds: ['p1'],
  projects: [{ id: 'p1', name: 'Alpha' }],
  email: null,
  createdBy: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  expiresAt: new Date(Date.now() + 6.5 * 86_400_000).toISOString(),
  usedAt: null,
  status: 'pending',
} as Invite;
const me = (extra: Partial<AuthMe>): AuthMe =>
  ({ user: owner, authRequired: true, canManageUsers: false, canInvite: true, ...extra }) as AuthMe;

describe('InvitesSection', () => {
  it('renders nothing without canInvite', () => {
    expect(renderStatic(<InvitesSection />, { data: [[keys.me(), me({ canInvite: false })]] })).toBe('');
  });

  it('owner: New invite link button and his invites', () => {
    const html = renderStatic(<InvitesSection />, {
      data: [
        [keys.me(), me({})],
        [keys.invites(), [invite]],
        [
          keys.memberships(),
          [
            { userId: 'u2', projectId: 'p1', projectName: 'Alpha', role: 'owner' },
            { userId: 'u2', projectId: 'p2', projectName: 'Beta', role: 'member' },
          ],
        ],
      ],
    });
    expect(html).toContain('New invite link');
    expect(html).toContain('Revoke');
    expect(html).toContain('expires in 6 days');
    // the form lives in the dialog (a Radix portal, not in static markup)
    expect(html).not.toContain('aria-label="Invite role"');
  });
});
