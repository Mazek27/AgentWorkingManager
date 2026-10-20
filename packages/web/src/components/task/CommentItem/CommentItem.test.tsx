import type { AuthMe, Comment } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { CommentItem, commentAuthorName, commentPermissions } from './CommentItem';

const base: Comment = {
  id: 'c1',
  taskId: 't1',
  body: 'Hello @Bob',
  agentId: null,
  agentName: null,
  userId: 'u1',
  userName: 'Alice',
  createdAt: '2026-01-01T10:00:00.000Z',
  editedAt: null,
  deletedAt: null,
  mentions: [],
};
const user = (id: string, role: 'admin' | 'member' | 'viewer') =>
  ({
    user: { id, name: id, role },
    authRequired: true,
    canManageUsers: role === 'admin',
    canInvite: false,
  }) as unknown as AuthMe;
const anon = { user: null, authRequired: false, canManageUsers: true, canInvite: true } as AuthMe;
const now = Date.parse('2026-01-01T10:05:00.000Z');

function render(comment: Comment, me: AuthMe, extra: { readOnly?: boolean } = {}) {
  return renderStatic(<CommentItem comment={comment} projectId="p1" taskId="t1" now={now} {...extra} />, {
    data: [[keys.me(), me]],
  });
}

describe('CommentItem', () => {
  it('shows author, anchor id and the body', () => {
    const html = render(base, user('u2', 'member'));
    expect(html).toContain('id="comment-c1"');
    expect(html).toContain('Alice');
    expect(html).toContain('Hello @Bob');
    expect(html).not.toContain('(edited)');
  });

  it('shows the edited note and a placeholder for a deleted comment', () => {
    expect(render({ ...base, editedAt: '2026-01-01T10:02:00.000Z' }, user('u2', 'member'))).toContain('(edited)');
    const html = render({ ...base, body: '', deletedAt: '2026-01-01T10:03:00.000Z' }, user('u1', 'member'));
    expect(html).toContain('Comment deleted');
    expect(html).not.toContain('>Edit<');
  });

  it('own comment: Edit and Delete; someone else: none; admin: Delete only', () => {
    const own = render(base, user('u1', 'member'));
    expect(own).toContain('>Edit</button>');
    expect(own).toContain('>Delete</button>');
    const other = render(base, user('u2', 'member'));
    expect(other).not.toContain('>Edit</button>');
    expect(other).not.toContain('>Delete</button>');
    const admin = render(base, user('u2', 'admin'));
    expect(admin).not.toContain('>Edit</button>');
    expect(admin).toContain('>Delete</button>');
    expect(render(base, user('u1', 'member'), { readOnly: true })).not.toContain('>Edit</button>');
  });

  it('permissions: anonymous owner owns anonymous comments only; agents never own; viewers nothing', () => {
    const anonymous = { agentId: null, userId: null };
    expect(commentPermissions(anonymous, anon)).toEqual({ canEdit: true, canDelete: true });
    expect(commentPermissions({ agentId: null, userId: 'u1' }, anon)).toEqual({ canEdit: false, canDelete: true });
    expect(commentPermissions({ agentId: 'a1', userId: null }, anon)).toEqual({ canEdit: false, canDelete: true });
    // Auth off: the local owner is admin, so Delete on every comment, Edit only on own.
    expect(commentPermissions({ agentId: 'a1', userId: null }, anon).canDelete).toBe(true);
    expect(commentPermissions({ agentId: null, userId: 'u1' }, anon).canDelete).toBe(true);
    expect(commentPermissions(anonymous, user('u1', 'viewer'))).toEqual({ canEdit: false, canDelete: false });
    expect(commentPermissions(anonymous, undefined)).toEqual({ canEdit: false, canDelete: false });
  });

  it('author name: agent, user, or You (UI)', () => {
    expect(commentAuthorName({ agentId: 'a1', agentName: 'bot', userName: null })).toBe('bot');
    expect(commentAuthorName({ agentId: null, agentName: null, userName: 'Alice' })).toBe('Alice');
    expect(commentAuthorName({ agentId: null, agentName: null, userName: null })).toBe('You (UI)');
  });
});
