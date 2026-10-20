import type { LeaseState } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { LeaseList, LeasePanel } from './LeasePanel';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();

const lease: LeaseState = {
  projectId: 'p1',
  name: 'deploy',
  holder: {
    agentId: 'a1',
    agent: { id: 'a1', name: 'holder-agent', staleAt: at(-1000) },
    taskId: 't1',
    taskKey: 'AWM-1',
    note: null,
    ttlSeconds: 1800,
    acquiredAt: at(-5 * 60_000),
    renewedAt: at(-60_000),
    expiresAt: at(20 * 60_000),
  },
  queue: [
    {
      agentId: 'a2',
      agent: { id: 'a2', name: 'waiter-agent', staleAt: null },
      taskId: 't2',
      taskKey: 'AWM-2',
      note: null,
      enqueuedAt: at(-2 * 60_000),
      seenAt: at(-1000),
      position: 1,
    },
  ],
};

const me = (canManageUsers: boolean) => ({ user: null, authRequired: false, canManageUsers, canInvite: false });

describe('LeaseList', () => {
  it('shows holder, stale badge, task link and queue', () => {
    const html = renderStatic(<LeaseList leases={[lease]} now={NOW} />);
    expect(html).toContain('deploy');
    expect(html).toContain('holder-agent');
    expect(html).toContain('stale');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('AWM-1');
    expect(html).toContain('waiter-agent');
    expect(html).toContain('#1');
    expect(html).not.toContain('Force release');
  });

  it('renders nothing without leases', () => {
    expect(renderStatic(<LeaseList leases={[]} now={NOW} />)).toBe('');
  });

  it('shows the force button when allowed', () => {
    expect(renderStatic(<LeaseList leases={[lease]} now={NOW} onForceRelease={() => {}} />)).toContain('Force release');
  });
});

describe('LeasePanel', () => {
  const seeded = [keys.leases('p1'), { leases: [lease] }] as const;
  it('hides force release for non-admins', () => {
    const html = renderStatic(<LeasePanel projectId="p1" />, { data: [seeded, [keys.me(), me(false)]] });
    expect(html).toContain('holder-agent');
    expect(html).not.toContain('Force release');
  });
  it('shows force release for admins', () => {
    const html = renderStatic(<LeasePanel projectId="p1" />, { data: [seeded, [keys.me(), me(true)]] });
    expect(html).toContain('Force release');
  });
  it('renders nothing while empty', () => {
    expect(renderStatic(<LeasePanel projectId="p1" />, { data: [[keys.leases('p1'), { leases: [] }]] })).toBe('');
  });
});
