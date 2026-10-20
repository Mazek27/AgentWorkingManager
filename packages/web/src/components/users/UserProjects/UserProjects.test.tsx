import type { User, UserMembership } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { UserProjects } from './UserProjects';

const user = (role: User['role']): User => ({
  id: 'u2',
  name: 'Ola',
  role,
  isBootstrap: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: null,
  deactivatedAt: null,
  email: null,
});

const membership = (projectName: string, role: UserMembership['role'] = 'member'): UserMembership => ({
  userId: 'u2',
  projectId: `p-${projectName.toLowerCase()}`,
  projectName,
  role,
});

describe('UserProjects', () => {
  it('an admin sees every project', () => {
    const html = renderStatic(<UserProjects user={user('admin')} memberships={[]} />);
    expect(html).toContain('All projects');
  });

  it('a member without memberships sees only the open projects', () => {
    const html = renderStatic(<UserProjects user={user('member')} memberships={[]} />);
    expect(html).toContain('Open projects only');
  });

  it('renders nothing while the memberships are loading', () => {
    expect(renderStatic(<UserProjects user={user('member')} />)).toBe('');
  });

  it('links each membership to the project Access section and marks owners', () => {
    const html = renderStatic(
      <UserProjects user={user('member')} memberships={[membership('Beta', 'owner'), membership('Alpha')]} />,
    );
    expect(html).toContain('href="/projects/p-alpha/settings#access"');
    expect(html).toContain('href="/projects/p-beta/settings#access"');
    expect(html).toContain('owner</span>');
    expect(html).toContain('opacity-70');
    expect(html).toContain('bg-accent-chip');
    expect(html.indexOf('Alpha')).toBeLessThan(html.indexOf('Beta'));
  });

  it('shows at most three chips and the rest behind a Meta "+N" chip (plain neutral tint) with a tooltip', () => {
    const list = ['A', 'B', 'C', 'D', 'E'].map((n) => membership(n));
    const html = renderStatic(<UserProjects user={user('member')} memberships={list} />);
    expect(html).toContain('>+2<');
    expect(html).toContain('aria-label="2 more projects"');
    expect(html).toContain('bg-chip text-fg-body');
    expect(html).not.toContain('text-muted');
    expect(html).not.toContain('font-mono');
    expect(html).not.toContain('font-semibold');
    expect(html).not.toContain('shadow-[inset');
    expect(html).toContain('data-tip="D, E"');
    expect(html).not.toContain('href="/projects/p-d/settings#access"');
  });
});
