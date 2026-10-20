import type { NotificationFeed as Feed, InAppNotification } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { NotificationFeed } from './NotificationFeed';

const row = (id: string, extra: Partial<InAppNotification> = {}): InAppNotification => ({
  id,
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  activityId: null,
  kind: 'done',
  reason: 'watching',
  title: `Title ${id}`,
  body: '',
  url: '/projects/p1/tasks/t1',
  actorName: null,
  createdAt: '2026-10-13T10:00:00.000Z',
  readAt: null,
  ...extra,
});

const me = { user: { id: 'u1', name: 'Ola', role: 'member' }, authRequired: true, canManageUsers: false };
const seeded = (page: Feed) =>
  [
    [keys.me(), me],
    [keys.notificationFeed(false), { pages: [page], pageParams: [undefined] }],
  ] as const;

describe('NotificationFeed', () => {
  it('lists the rows with the unread count and an enabled "Mark all read"', () => {
    const html = renderStatic(<NotificationFeed />, {
      data: seeded({
        notifications: [row('a'), row('b', { readAt: '2026-10-13T10:01:00.000Z' })],
        unreadCount: 1,
        nextBefore: null,
      }),
    });
    expect(html).toContain('Title a');
    expect(html).toContain('Title b');
    expect(html).toContain('1 unread');
    expect(html).not.toMatch(/<button[^>]* disabled=""[^>]*>Mark all read<\/button>/);
  });

  it('Mentions filter: tabs, its own feed and "No mentions yet"', () => {
    const html = renderStatic(<NotificationFeed kind="mentioned" onKindChange={() => {}} />, {
      data: [
        [keys.me(), me],
        [
          keys.notificationFeed(false, 'mentioned'),
          { pages: [{ notifications: [], unreadCount: 2, nextBefore: null }], pageParams: [undefined] },
        ],
      ],
    });
    expect(html).toContain('>All</button>');
    expect(html).toMatch(/<button[^>]*aria-selected="true"[^>]*>Mentions<\/button>/);
    expect(html).toContain('No mentions yet');
  });

  it('empty state, with Mark all read disabled', () => {
    const html = renderStatic(<NotificationFeed />, {
      data: seeded({ notifications: [], unreadCount: 0, nextBefore: null }),
    });
    expect(html).toContain('No notifications yet');
    expect(html).toContain('All caught up');
    expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Mark all read<\/button>/);
  });
});
