import type { InAppNotification } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { STACK_MAX, stackNotices } from './stackNotices';

const row = (id: string, over: Partial<InAppNotification> = {}): InAppNotification => ({
  id,
  projectId: 'p',
  taskId: 't',
  subtaskId: null,
  activityId: null,
  kind: 'needsInput',
  reason: 'direct',
  title: `Title ${id}`,
  body: 'First line\nSecond',
  url: `/inbox?question=${id}`,
  actorName: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  readAt: null,
  ...over,
});

describe('stackNotices', () => {
  it('maps a row to badge, title, first body line and an action link', () => {
    const [n] = stackNotices([row('a')]);
    expect(n).toMatchObject({
      id: 'a',
      badge: 'Needs input',
      title: 'Title a',
      text: 'First line',
      action: { label: 'Answer', href: '/inbox?question=a' },
    });
  });

  it('drops read and hidden rows and dedupes by id, keeping the order', () => {
    const rows = [row('a'), row('a'), row('b', { readAt: 'x' }), row('c'), row('d')];
    expect(stackNotices(rows, { hidden: new Set(['c']) }).map((n) => n.id)).toEqual(['a', 'd']);
  });

  it('caps at five', () => {
    const rows = Array.from({ length: 9 }, (_, i) => row(`n${i}`));
    expect(stackNotices(rows)).toHaveLength(STACK_MAX);
    expect(STACK_MAX).toBe(5);
  });

  it('uses the kind for badge and action label', () => {
    expect(stackNotices([row('r', { kind: 'inReview' })])[0]).toMatchObject({
      badge: 'In review',
      action: { label: 'Review' },
    });
  });
});
