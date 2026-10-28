import type { AuthMe, Device } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { DevicesPage } from './DevicesPage';

const device = (extra: Partial<Device> = {}): Device => ({
  id: 'd1',
  name: 'Anna phone',
  status: 'approved',
  user: { id: 'u1', name: 'Anna' },
  approvedBy: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  approvedAt: '2026-10-01T00:00:00.000Z',
  tokenIssuedAt: '2026-10-01T00:00:00.000Z',
  rejectedAt: null,
  revokedAt: null,
  lastSeenAt: '2026-10-02T00:00:00.000Z',
  lastIp: '192.168.1.50',
  userAgent: null,
  sessions: [
    {
      id: 's1',
      host: 'kamery.home',
      createdAt: '2026-10-01T00:00:00.000Z',
      lastSeenAt: '2026-10-02T00:00:00.000Z',
      lastIp: null,
      revokedAt: null,
    },
  ],
  ...extra,
});

const me = { canManageUsers: true, user: { id: 'u1', name: 'Anna' } } as unknown as AuthMe;
const render = (devices: Device[]) =>
  renderStatic(<DevicesPage />, {
    data: [
      [keys.me(), me],
      [keys.devices(), { devices }],
      [keys.users(), []],
    ],
  });

describe('DevicesPage', () => {
  it('lists pending requests first with Approve and Reject', () => {
    const html = render([device({ id: 'p', name: 'New tablet', status: 'pending', sessions: [] }), device()]);
    expect(html).toContain('Waiting for approval');
    expect(html).toContain('New tablet');
    expect(html).toContain('Approve');
    expect(html).toContain('Reject');
    expect(html.indexOf('New tablet')).toBeLessThan(html.indexOf('Anna phone'));
  });

  it('an approved device shows user, last IP, services, Revoke, Rename and Delete', () => {
    const html = render([device()]);
    expect(html).toContain('acts as Anna');
    expect(html).toContain('192.168.1.50');
    expect(html).toContain('kamery.home');
    expect(html).toContain('Revoke');
    expect(html).toContain('aria-label="Rename Anna phone"');
    expect(html).toContain('aria-label="Delete Anna phone"');
    expect(html).not.toContain('Waiting for approval');
  });

  it('empty list', () => {
    expect(render([])).toContain('No devices yet');
  });
});
