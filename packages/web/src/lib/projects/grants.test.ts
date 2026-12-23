import { describe, expect, it } from 'vitest';
import { grantState, grantValidUntil, localDate } from './grants';

const now = new Date('2026-12-23T12:00:00').getTime();
const grant = {
  topic: 'run-budget',
  limits: null,
  validUntil: '2027-01-01T00:00:00.000Z',
  revokedAt: null,
  live: true,
};

describe('grants', () => {
  it('takes the end of the picked local day, and nothing that is already over', () => {
    expect(grantValidUntil('2026-12-23', now)).toBe(new Date('2026-12-23T23:59:59.999').toISOString());
    expect(grantValidUntil('2026-12-22', now)).toBeNull();
    expect(grantValidUntil('', now)).toBeNull();
    expect(localDate(now)).toBe('2026-12-23');
  });

  it('reads the state from the grant, not the status', () => {
    expect(grantState(grant, 'accepted', now).label).toBe('active');
    expect(grantState({ ...grant, live: false, revokedAt: grant.validUntil }, 'accepted', now).label).toBe('revoked');
    expect(grantState({ ...grant, validUntil: '2026-01-01T00:00:00.000Z' }, 'accepted', now).label).toBe('expired');
    expect(grantState({ ...grant, live: false }, 'superseded', now).label).toBe('superseded');
  });
});
