import type { Invite } from '@awm/shared';
import { describe, expect, it } from 'vitest';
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
    usedAt: null,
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
    expect(html).toContain('expires in 6 days');
    expect(html).toContain('font-mono');
    expect(html).toContain('Alpha');
    expect(html).toContain('a@b.co');
    expect(html).toContain('by Karol');
    expect(html).toContain('Resend');
    expect(html).toContain('Revoke');
  });

  it('accepted caption comes from usedAt', () => {
    expect(render(invite({ status: 'accepted', usedAt: '2026-10-01T12:00:00.000Z' }))).toContain('accepted 12h ago');
  });

  it('expired: Resend only', () => {
    const html = render(invite({ status: 'expired', expiresAt: '2026-09-28T00:00:00.000Z' }));
    expect(html).toContain('expired 4d ago');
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

  it('status chips are State family: pending amber dot, accepted green check, expired neutral dot, revoked red dot', () => {
    const pending = render(invite());
    expect(pending).toContain('bg-amber-chip');
    expect(pending).toContain('size-1.5');
    const accepted = render(invite({ status: 'accepted' }));
    expect(accepted).toContain('bg-green-chip');
    expect(accepted).toContain('<svg');
    expect(accepted).not.toContain('size-1.5');
    const expired = render(invite({ status: 'expired' }));
    expect(expired).toContain('bg-chip');
    expect(expired).toContain('size-1.5');
    const revoked = render(invite({ status: 'revoked' }));
    expect(revoked).toContain('bg-red-bg');
    expect(revoked).toContain('size-1.5');
  });

  it('role is a Meta chip (not bold text)', () => {
    const html = render(invite());
    expect(html).toMatch(/<span class="[^"]*bg-chip[^"]*">Member<\/span>/);
  });
});
