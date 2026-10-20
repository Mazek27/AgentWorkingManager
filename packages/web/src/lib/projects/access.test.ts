import type { User } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { addableUsers, hasActiveOwner } from './access';

const user = (id: string, extra: Partial<User> = {}) =>
  ({ id, name: id, role: 'member', deactivatedAt: null, ...extra }) as User;

describe('project access helpers', () => {
  it('an active owner is an active owner member who is not a viewer', () => {
    expect(hasActiveOwner([])).toBe(false);
    expect(hasActiveOwner([{ role: 'member', active: true, userRole: 'admin' }])).toBe(false);
    expect(hasActiveOwner([{ role: 'owner', active: false, userRole: 'member' }])).toBe(false);
    expect(hasActiveOwner([{ role: 'owner', active: true, userRole: 'viewer' }])).toBe(false);
    expect(hasActiveOwner([{ role: 'owner', active: true, userRole: 'member' }])).toBe(true);
  });

  it('addable users are active non-members, by name', () => {
    const users = [user('zed'), user('amy'), user('bob', { deactivatedAt: '2026-10-01T00:00:00.000Z' }), user('cat')];
    expect(addableUsers(users, [{ userId: 'cat' }]).map((u) => u.id)).toEqual(['amy', 'zed']);
  });
});
