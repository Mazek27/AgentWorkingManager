import type { Comment } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { pendingAgentReplies, threadComments } from './threads';

const NOW = Date.parse('2026-01-01T12:00:00.000Z');
const c = (id: string, at: string, extra: Partial<Comment> = {}): Comment => ({
  id,
  taskId: 't1',
  parentCommentId: null,
  body: id,
  agentId: null,
  agentName: null,
  userId: 'u1',
  userName: 'Alice',
  createdAt: `2026-01-01T${at}:00.000Z`,
  editedAt: null,
  deletedAt: null,
  mentions: [],
  reactions: [],
  ...extra,
});
const agent = (
  id: string,
  extra: { staleAt?: string | null; removedAt?: string | null; lastSeenAt?: string } = {},
) => ({
  id,
  name: `agent-${id}`,
  lastSeenAt: new Date(NOW - 10_000).toISOString(),
  staleAt: null,
  removedAt: null,
  ...extra,
});
const mention = (id: string) => [{ kind: 'agent' as const, id, name: `agent-${id}` }];

describe('threadComments', () => {
  it('groups replies under their root in root order; a reply without its root is an orphan thread', () => {
    const threads = threadComments([
      c('r1', '10:00'),
      c('x', '10:01', { parentCommentId: 'gone' }),
      c('r2', '10:02'),
      c('a', '10:03', { parentCommentId: 'r1' }),
      c('b', '10:04', { parentCommentId: 'r2' }),
    ]);
    expect(threads.map((t) => [t.root.id, t.replies.map((r) => r.id), t.orphan])).toEqual([
      ['r1', ['a'], false],
      ['x', [], true],
      ['r2', ['b'], false],
    ]);
  });
});

describe('pendingAgentReplies', () => {
  it('lists live mentioned agents until they comment after the mention', () => {
    const root = c('r1', '10:00', { mentions: mention('a1') });
    const all = [root];
    const [thread] = threadComments(all);
    expect(pendingAgentReplies(thread!, all, [agent('a1')], NOW)).toEqual([{ agentId: 'a1', name: 'agent-a1' }]);
    const reply = c('a', '10:05', { parentCommentId: 'r1', agentId: 'a1', agentName: 'agent-a1', userId: null });
    const answered = [root, reply];
    expect(pendingAgentReplies(threadComments(answered)[0]!, answered, [agent('a1')], NOW)).toEqual([]);
  });

  it('skips stale, idle, removed and unknown agents, user mentions and deleted comments', () => {
    const root = c('r1', '10:00', {
      mentions: [...mention('stale'), ...mention('idle'), ...mention('gone'), ...mention('nobody')],
    });
    const deleted = c('d', '10:01', {
      parentCommentId: 'r1',
      deletedAt: '2026-01-01T10:02:00.000Z',
      mentions: mention('a1'),
    });
    const all = [root, deleted];
    const agents = [
      agent('stale', { staleAt: '2026-01-01T11:00:00.000Z' }),
      agent('idle', { lastSeenAt: '2025-12-31T00:00:00.000Z' }),
      agent('gone', { removedAt: '2026-01-01T11:00:00.000Z' }),
      agent('a1'),
    ];
    expect(pendingAgentReplies(threadComments(all)[0]!, all, agents, NOW)).toEqual([]);
  });
});
