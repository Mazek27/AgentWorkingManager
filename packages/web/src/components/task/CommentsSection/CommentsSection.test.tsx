import type { AuthMe, Comment } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { CommentsSection, commentIdFromHash } from './CommentsSection';

const comment = (id: string, body: string): Comment => ({
  id,
  taskId: 't1',
  body,
  agentId: null,
  agentName: null,
  userId: 'u1',
  userName: 'Alice',
  createdAt: '2026-01-01T10:00:00.000Z',
  editedAt: null,
  deletedAt: null,
  mentions: [],
});
const task = (comments: Comment[], total = comments.length) =>
  ({ id: 't1', projectId: 'p1', comments, commentsTotal: total }) as unknown as TaskDetail;
const me = (role: 'member' | 'viewer') =>
  ({
    user: { id: 'u1', name: 'Alice', role },
    authRequired: true,
    canManageUsers: false,
    canInvite: false,
  }) as unknown as AuthMe;
const render = (t: TaskDetail, role: 'member' | 'viewer' = 'member', readOnly = false) =>
  renderStatic(<CommentsSection task={t} readOnly={readOnly} />, { data: [[keys.me(), me(role)]] });

describe('CommentsSection', () => {
  it('lists the comments oldest first with the count and a composer', () => {
    const html = render(task([comment('c1', 'first'), comment('c2', 'second')]));
    expect(html).toContain('Comments');
    expect(html).toContain('· 2');
    expect(html.indexOf('first')).toBeLessThan(html.indexOf('second'));
    expect(html).not.toContain('Show older');
    expect(html).toContain('>Comment</button>');
  });

  it('shows "Show older" when the task has more comments than loaded', () => {
    expect(render(task([comment('c2', 'second')], 5))).toContain('>Show older</button>');
  });

  it('empty state', () => {
    expect(render(task([]))).toContain('No comments yet.');
  });

  it('no composer for viewers or a read-only page', () => {
    expect(render(task([comment('c1', 'x')]), 'viewer')).not.toContain('role="combobox"');
    expect(render(task([comment('c1', 'x')]), 'member', true)).not.toContain('role="combobox"');
  });

  it('reads the comment id from the hash', () => {
    expect(commentIdFromHash('#comment-abc_1')).toBe('abc_1');
    expect(commentIdFromHash('#notes')).toBeNull();
    expect(commentIdFromHash('')).toBeNull();
  });
});
