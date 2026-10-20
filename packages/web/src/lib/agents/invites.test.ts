import { describe, expect, it } from 'vitest';
import { inviteCaption, untilText } from './invites';

const now = Date.parse('2026-10-10T00:00:00.000Z');
const base = { usedAt: null, createdAt: '2026-10-01T00:00:00.000Z', expiresAt: '2026-10-16T00:00:00.000Z' };

describe('inviteCaption', () => {
  it('pending: expires in N days', () => {
    expect(inviteCaption({ ...base, status: 'pending' }, now)).toBe('expires in 6 days');
  });
  it('accepted: from usedAt', () => {
    expect(inviteCaption({ ...base, status: 'accepted', usedAt: '2026-10-06T00:00:00.000Z' }, now)).toBe(
      'accepted 4d ago',
    );
  });
  it('expired: from expiresAt', () => {
    expect(inviteCaption({ ...base, status: 'expired', expiresAt: '2026-10-08T00:00:00.000Z' }, now)).toBe(
      'expired 2d ago',
    );
  });
  it('revoked: created ago', () => {
    expect(inviteCaption({ ...base, status: 'revoked' }, now)).toBe('created 9d ago');
  });
});

describe('untilText', () => {
  it('scales the unit', () => {
    expect(untilText('2026-10-10T00:00:30.000Z', now)).toBe('soon');
    expect(untilText('2026-10-10T00:12:00.000Z', now)).toBe('in 12 minutes');
    expect(untilText('2026-10-10T01:00:00.000Z', now)).toBe('in 1 hour');
    expect(untilText('2026-10-11T00:00:00.000Z', now)).toBe('in 1 day');
  });
});
