import { describe, expect, it } from 'vitest';
import type { AuthMe, User } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { UsersPage } from './UsersPage';

const user = (id: string, name: string, extra: Partial<User> = {}): User => ({
  id,
  name,
  role: 'member',
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: null,
  deactivatedAt: null,
  email: null,
  ...extra,
});

const admin = user('u1', 'admin', { role: 'admin', isBootstrap: true, lastSeenAt: new Date().toISOString() });
const ola = user('u2', 'Ola');
const gone = user('u3', 'Zed', { deactivatedAt: '2026-10-02T00:00:00.000Z' });

const render = (me: AuthMe, list: User[] = [admin, ola, gone]) =>
  renderStatic(<UsersPage />, { data: [[keys.users(), list], [keys.me(), me]] });

describe('UsersPage', () => {
  it('an admin gets the add form and row actions; the bootstrap user has none', () => {
    const html = render({ user: admin, authRequired: true, canManageUsers: true, canInvite: false });
    expect(html).toContain('aria-label="Add user"');
    expect(html).toContain('aria-label="Role of Ola"');
    expect(html).not.toContain('aria-label="Role of admin"');
    expect(html).toContain('server token');
    expect(html).toContain('>you<');
    expect(html).toContain('New login link');
    expect(html).toContain('Reactivate');
    expect(html).toContain('never signed in');
  });

  it('an admin gets the email panel and editors; a member gets neither and sees no foreign emails', () => {
    const withMail = user('u2', 'Ola', { email: 'ola@example.com' });
    const adminHtml = render({ user: admin, authRequired: true, canManageUsers: true, canInvite: false }, [admin, withMail]);
    expect(adminHtml).toContain('aria-label="Email"');
    expect(adminHtml).toContain('aria-label="User email"');
    expect(adminHtml).toContain('value="ola@example.com"');
    const memberHtml = render({ user: ola, authRequired: true, canManageUsers: false, canInvite: false }, [admin, user('u2', 'Ola', { email: 'ola@example.com' })]);
    expect(memberHtml).not.toContain('aria-label="Email"');
    expect(memberHtml).not.toContain('aria-label="User email"');
    expect(memberHtml).not.toContain('Save email');
    expect(memberHtml).toContain('ola@example.com');
  });

  it('a member sees the list read-only', () => {
    const html = render({ user: ola, authRequired: true, canManageUsers: false, canInvite: false });
    expect(html).not.toContain('aria-label="Add user"');
    expect(html).not.toContain('New login link');
    expect(html).not.toContain('Deactivate');
    expect(html).toContain('Member');
  });

  it('lists each user\'s projects in the row, linked to the Access section', () => {
    const html = renderStatic(<UsersPage />, {
      data: [
        [keys.users(), [admin, ola]],
        [keys.me(), { user: admin, authRequired: true, canManageUsers: true, canInvite: false }],
        [
          keys.memberships(),
          [{ userId: 'u2', projectId: 'p9', projectName: 'Beta', role: 'owner' }],
        ],
      ],
    });
    expect(html).toContain('All projects');
    expect(html).toContain('href="/projects/p9/settings#access"');
    expect(html).toContain('>Beta<span');
    expect(html).toContain('owner</span>');
  });

  it('shows the empty state without users', () => {
    const html = render({ user: null, authRequired: false, canManageUsers: true, canInvite: false }, []);
    expect(html).toContain('No named users yet');
    expect(html).toContain('aria-label="Add user"');
  });

  it('shows the Invites section only when the caller can invite', () => {
    const off = render({ user: ola, authRequired: true, canManageUsers: false, canInvite: false });
    expect(off).not.toContain('aria-label="Invites"');
    const on = render({ user: admin, authRequired: true, canManageUsers: true, canInvite: true });
    expect(on).toContain('aria-label="Invites"');
    expect(on).toContain('aria-label="Invite user"');
  });
});
