import type { ProjectDigest } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  MAIL_ITEM_CAP,
  type NotificationMailItem,
  renderDigestMail,
  renderNotificationMail,
  renderTestMail,
} from './templates.js';

const ctx = { publicUrl: 'https://awm.example.com' };
const item = (n: number, over: Partial<NotificationMailItem> = {}): NotificationMailItem => ({
  title: `Task ${n}`,
  body: `body ${n}`,
  url: `/tasks/t${n}`,
  kind: 'taskDone',
  reason: 'assigned',
  projectName: 'Proj',
  actorName: 'Ann',
  ...over,
});
const sec = { total: 0, items: [] };
const digest = (over: Record<string, unknown> = {}) =>
  ({
    project: { id: 'p', name: 'Proj' },
    since: '2026-03-01T10:00:00.000Z',
    until: '2026-03-02T10:00:00.000Z',
    generatedAt: '2026-03-02T10:00:00.000Z',
    statusCounts: { todo: 1, in_progress: 0, in_review: 0, blocked: 0, done: 2 },
    closed: sec,
    opened: sec,
    blocked: sec,
    questions: sec,
    inReview: sec,
    orphaned: sec,
    overdue: sec,
    agents: sec,
    completedSprints: sec,
    activeSprint: null,
    ...over,
  }) as unknown as ProjectDigest;

describe('renderNotificationMail', () => {
  it('single item: subject is the title, absolute link, footer', () => {
    const m = renderNotificationMail([item(1)], ctx);
    expect(m.subject).toBe('AWM: Task 1');
    expect(m.html).toContain('href="https://awm.example.com/tasks/t1"');
    expect(m.html).toContain('href="https://awm.example.com/settings/notifications"');
    expect(m.text).toContain('https://awm.example.com/tasks/t1');
    expect(m.html).not.toMatch(/<img/i);
  });
  it('escapes user text and drops non-path urls', () => {
    const m = renderNotificationMail(
      [item(1, { title: '<script>alert(1)</script>', body: '"x" & <b>', url: 'javascript:alert(1)' })],
      ctx,
    );
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.html).toContain('&amp;');
    expect(m.html).not.toContain('javascript:');
    expect(renderNotificationMail([item(1, { url: '//evil.io/x' })], ctx).html).not.toContain('evil.io');
  });
  it('strips CR/LF from the subject and caps it', () => {
    const m = renderNotificationMail([item(1, { title: 'Hi\r\nBcc: evil@x.io' })], ctx);
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(renderNotificationMail([item(1, { title: 'x'.repeat(500) })], ctx).subject.length).toBe(200);
  });
  it('batch of 3', () => {
    const m = renderNotificationMail([item(1), item(2), item(3)], ctx);
    expect(m.subject).toBe('AWM: 3 updates');
    expect(m.text).toContain('Task 3');
    expect(m.text).not.toContain('more');
  });
  it('batch of 25 shows 20 and +5 more', () => {
    const m = renderNotificationMail(
      Array.from({ length: 25 }, (_, i) => item(i + 1)),
      ctx,
    );
    expect(m.subject).toBe('AWM: 25 updates');
    expect(m.text).toContain(`Task ${MAIL_ITEM_CAP}\n`);
    expect(m.text).not.toContain('Task 21');
    expect(m.text).toContain('+5 more');
    expect(m.html).toContain('+5 more');
  });
  it('tolerates a trailing slash in publicUrl', () => {
    expect(renderNotificationMail([item(1)], { publicUrl: 'https://a.io/' }).html).toContain(
      'href="https://a.io/tasks/t1"',
    );
  });
});

describe('renderDigestMail', () => {
  it('empty digest', () => {
    const m = renderDigestMail(digest(), ctx);
    expect(m.subject).toBe('AWM: Proj digest');
    expect(m.html).toContain('Nothing to report');
    expect(m.text).toContain('# Proj digest');
    expect(m.text).toContain('Manage notifications');
  });
  it('escapes and shows sections', () => {
    const m = renderDigestMail(
      digest({
        project: { id: 'p', name: 'P<i>' },
        opened: {
          total: 3,
          items: [{ taskId: 'a', title: '<b>x</b>', status: 'todo', createdAt: '2026-03-01T10:00:00.000Z' }],
        },
      }),
      ctx,
    );
    expect(m.html).not.toContain('<b>x</b>');
    expect(m.html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(m.html).toContain('Opened (3)');
    expect(m.html).toContain('and 2 more tasks');
  });
  it('shows the board review findings (escaped), like the markdown digest', () => {
    const finding = { kind: 'stale_in_progress', taskId: 't', title: '<x>', detail: 'no activity', ageDays: 4 };
    const m = renderDigestMail(digest({ review: { total: 1, findings: { total: 1, items: [finding] } } }), ctx);
    expect(m.html).toContain('Board review (1)');
    expect(m.html).toContain('&lt;x&gt;');
    expect(m.html).toContain(', 4 d): no activity');
    expect(m.html).not.toContain('Nothing to report');
    expect(m.text).toContain('Board review');
  });
});

describe('renderTestMail', () => {
  it('names the recipient, escaped', () => {
    const m = renderTestMail(ctx, 'a<b>@x.io');
    expect(m.subject).toBe('AWM: test mail');
    expect(m.html).toContain('a&lt;b&gt;@x.io');
  });
});
