import { describe, expect, it } from 'vitest';
import { isForUser, loginUrl, userState } from './users';

describe('users helpers', () => {
  it('loginUrl joins the origin and the login path', () => {
    expect(loginUrl('http://localhost:4000/', '/#token=abc')).toBe('http://localhost:4000/#token=abc');
    expect(loginUrl('https://awm.example', '/#token=a%2Bb')).toBe('https://awm.example/#token=a%2Bb');
  });

  it('isForUser: addressed to the user or to anyone; everything without a user', () => {
    expect(isForUser({ toUserId: null }, 'u1')).toBe(true);
    expect(isForUser({ toUserId: 'u1' }, 'u1')).toBe(true);
    expect(isForUser({ toUserId: 'u2' }, 'u1')).toBe(false);
    expect(isForUser({ toUserId: 'u2' }, null)).toBe(true);
  });

  it('userState', () => {
    expect(userState({ deactivatedAt: '2026-01-01T00:00:00.000Z', lastSeenAt: null })).toBe('deactivated');
    expect(userState({ deactivatedAt: null, lastSeenAt: null })).toBe('never');
    expect(userState({ deactivatedAt: null, lastSeenAt: '2026-01-01T00:00:00.000Z' })).toBe('active');
  });
});
