import { describe, expect, it } from 'vitest';
import type { Invite } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { InviteRow } from './InviteRow';

const invite = (extra: Partial<Invite> = {}): Invite =>
  ({
    id: 'i1',
    role: 'member',
    projectIds: ['p1'],
    projects: [{ id: 'p1', name: 'Alpha' }],
    email: 'a@b.co',
    createdBy: { id: 'u1', name: 'Karol' },
    createdAt: '2026-10-01T00:00:00.000Z',
    expiresAt: '2026-10-08T00:00:00.000Z',
    status: 'pending',
    ...extra,
  }) as Invite;

const render = (i: Invite) =>
  renderStatic(
    <ul>
      <InviteRow invite={i} now={Date.parse('2026-10-02T00:00:00.000Z')} onLink={() => {}} onRevoke={() => {}} />
    </ul>,
  );

describe('InviteRow', () => {
  it('pending: details, Resend and Revoke', () => {
    const html = render(invite());
    expect(html).toContain('pending');
    expect(html).toContain('Alpha');
    expect(html).toContain('a@b.co');
    expect(html).toContain('by Karol');
    expect(html).toContain('Resend');
    expect(html).toContain('Revoke');
  });

  it('expired: Resend only', () => {
    const html = render(invite({ status: 'expired' }));
    expect(html).toContain('Resend');
    expect(html).not.toContain('Revoke');
  });

  it('accepted and revoked: no actions', () => {
    for (const status of ['accepted', 'revoked'] as const) {
      const html = render(invite({ status }));
      expect(html).not.toContain('Resend');
      expect(html).not.toContain('Revoke');
    }
  });
});
