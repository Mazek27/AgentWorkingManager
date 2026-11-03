import type { Agent, AuthMe, Comment } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { CommentsSection, commentIdFromHash } from './CommentsSection';

const comment = (id: string, body: string, extra: Partial<Comment> = {}): Comment => ({
  id,
  taskId: 't1',
  parentCommentId: null,
  body,
  agentId: null,
  agentName: null,
  userId: 'u1',
  userName: 'Alice',
  createdAt: '2026-01-01T10:00:00.000Z',
  editedAt: null,
  deletedAt: null,
  mentions: [],
  reactions: [],
  ...extra,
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
const liveAgent = {
  id: 'a1',
  name: 'main',
  lastSeenAt: new Date().toISOString(),
  staleAt: null,
  removedAt: null,
} as unknown as Agent;
const render = (t: TaskDetail, role: 'member' | 'viewer' = 'member', readOnly = false, agents: Agent[] = []) =>
  renderStatic(<CommentsSection task={t} readOnly={readOnly} />, {
    data: [
      [keys.me(), me(role)],
      [keys.agentsFor('p1'), agents],
    ],
  });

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

  it('renders replies indented under their root with a Reply action on roots only', () => {
    const html = render(
      task([comment('c1', 'root'), comment('c2', 'other root'), comment('c3', 'the reply', { parentCommentId: 'c1' })]),
    );
    expect(html.indexOf('>root<')).toBeLessThan(html.indexOf('the reply'));
    expect(html.indexOf('the reply')).toBeLessThan(html.indexOf('other root'));
    expect(html).toContain('aria-label="Thread of 2 comments"');
    expect(html.match(/data-reply="true"/g)).toHaveLength(1);
    expect(html.match(/>Reply<[/]button>/g)).toHaveLength(2);
    expect(render(task([comment('c1', 'root')]), 'viewer')).not.toContain('>Reply</button>');
  });

  it('shows a thinking row while a mentioned live agent has not answered', () => {
    const mention = [{ kind: 'agent' as const, id: 'a1', name: 'main' }];
    const asked = comment('c1', 'ping @main', { mentions: mention });
    const pending = render(task([asked]), 'member', false, [liveAgent]);
    expect(pending).toContain('role="status"');
    expect(pending).toContain('main is thinking…');
    const answer = comment('c2', 'done', {
      parentCommentId: 'c1',
      agentId: 'a1',
      agentName: 'main',
      userId: null,
      createdAt: '2026-01-01T10:05:00.000Z',
    });
    expect(render(task([asked, answer]), 'member', false, [liveAgent])).not.toContain('thinking');
    const stale = { ...liveAgent, staleAt: '2026-01-01T11:00:00.000Z' } as Agent;
    expect(render(task([asked]), 'member', false, [stale])).not.toContain('thinking');
  });
});
