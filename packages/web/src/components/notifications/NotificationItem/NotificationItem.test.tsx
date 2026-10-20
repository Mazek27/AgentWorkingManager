import type { InAppNotification } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { NotificationItem } from './NotificationItem';

const NOW = Date.parse('2026-10-13T10:05:00.000Z');

const row = (extra: Partial<InAppNotification> = {}): InAppNotification => ({
  id: 'n1',
  projectId: 'p1',
  taskId: 't1',
  subtaskId: null,
  activityId: 'a1',
  kind: 'blocked',
  reason: 'watching',
  title: 'Task blocked',
  body: 'Fix login\nIn project AgentWorkingManager',
  url: '/projects/p1/tasks/t1',
  actorName: 'claude-code',
  createdAt: '2026-10-13T10:00:00.000Z',
  readAt: null,
  ...extra,
});

const render = (n: InAppNotification) =>
  renderStatic(
    <ul>
      <NotificationItem notification={n} now={NOW} onRead={() => {}} />
    </ul>,
  );

describe('NotificationItem', () => {
  it('unread: link to the url, title, body, actor, time, unread marker and a Mark read icon button', () => {
    const html = render(row());
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Task blocked');
    expect(html).toContain('line-clamp-2');
    expect(html).toContain('claude-code');
    expect(html).toContain('<time');
    expect(html).toContain('aria-label="Unread"');
    expect(html).toMatch(/<button[^>]*aria-label="Mark read"/);
    expect(html).toContain('data-tip="Mark read"');
    expect(html).toContain('data-unread="true"');
  });

  it('read: no marker and no Mark read button', () => {
    const html = render(row({ readAt: '2026-10-13T10:01:00.000Z', actorName: null }));
    expect(html).not.toContain('aria-label="Unread"');
    expect(html).not.toContain('Mark read');
    expect(html).not.toContain('data-unread');
    expect(html).not.toContain('claude-code');
  });

  it('due notifications carry the shared DueChip Alert form (overdue: red + warning icon; soon: amber)', () => {
    const over = render(
      row({ kind: 'due', title: 'Task overdue', body: 'Fix login - 2 days overdue (due 2020-01-01)' }),
    );
    expect(over).toMatch(/bg-red-bg[^"]*font-semibold[^>]*><svg[\s\S]*?<\/svg>[^<]*overdue/);
    const soon = render(row({ kind: 'due', title: 'Task due soon', body: 'Fix login - due tomorrow' }));
    expect(soon).toContain('due soon');
    expect(soon).toContain('bg-amber-chip');
    expect(render(row())).not.toContain('due soon');
  });
});
