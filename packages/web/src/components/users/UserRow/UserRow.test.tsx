import type { User } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { UserRow } from './UserRow';

const user = (extra: Partial<User> = {}): User => ({
  id: 'u2',
  name: 'Ola',
  role: 'member',
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: '2026-10-02T00:00:00.000Z',
  deactivatedAt: null,
  email: null,
  ...extra,
});

const NOW = Date.parse('2026-10-03T00:00:00.000Z');

const render = (u: User, isMe = false, canManage = false) =>
  renderStatic(
    <ul>
      <UserRow
        user={u}
        isMe={isMe}
        canManage={canManage}
        now={NOW}
        projects={[]}
        onToken={() => {}}
        onDeactivate={() => {}}
      />
    </ul>,
  );

describe('UserRow', () => {
  it('shows the "you" chip as accent Meta (weight 400) only for the current user', () => {
    const me = render(user(), true);
    expect(me).toContain('bg-accent-chip');
    expect(me).toContain('>you<');
    expect(render(user())).not.toContain('>you<');
  });

  it('shows the neutral "server token" chip for the bootstrap user', () => {
    const html = render(user({ isBootstrap: true, role: 'admin' }));
    expect(html).toContain('server token');
    expect(html).toContain('data-tip="Signs in with the server token (~/.awm/token)"');
  });

  it('deactivated: red State chip with a dot and a struck-through muted name', () => {
    const html = render(user({ deactivatedAt: '2026-10-02T00:00:00.000Z' }));
    expect(html).toContain('deactivated');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('size-1.5');
    expect(html).toContain('text-muted line-through');
    const active = render(user());
    expect(active).not.toContain('line-through');
    expect(active).not.toContain('deactivated');
  });

  it('a manager gets the Login link button and the overflow trigger, a viewer of the list neither', () => {
    const html = render(user(), false, true);
    expect(html).toContain('Login link');
    expect(html).toContain('aria-label="More actions for Ola"');
    const plain = render(user());
    expect(plain).not.toContain('Login link');
    expect(plain).not.toContain('More actions');
  });

  it('role is a neutral Meta chip when the viewer cannot edit it', () => {
    const html = render(user({ role: 'viewer' }));
    expect(html).toContain('Viewer');
    expect(html).toContain('bg-chip');
  });
});
