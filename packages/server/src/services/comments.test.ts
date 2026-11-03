import { COMMENT_EXCERPT_MAX, COMMENTS_IN_DETAIL, type ServerEvent, type UserRole } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { commentExcerpt, mentionMessageText } from './comments.js';
import { createServices, runAsUser, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let opened: ReturnType<typeof openDb>;

beforeEach(() => {
  opened = openDb(':memory:');
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => opened.sqlite.close());

const asUser = (u: { id: string; name: string }, role: UserRole = 'member') => ({ id: u.id, name: u.name, role });

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'claude-code-3f2a/sub-1', project: 'demo' });
  const bot2 = svc.agents.register({ name: 'reviewer', project: 'demo' }).agent;
  const karol = svc.users.create({ name: 'Karol Lukaszuk', role: 'member' }).user;
  const ola = svc.users.create({ name: 'Ola', role: 'member' }).user;
  const boss = svc.users.create({ name: 'Boss', role: 'admin' }).user;
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
  events.length = 0;
  return {
    agent,
    bot2,
    project,
    task,
    karol,
    ola,
    boss,
    actor: { agentId: agent.id },
    karolU: asUser(karol),
    olaU: asUser(ola),
    bossU: asUser(boss, 'admin'),
  };
};

const commentActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 100)
    .filter((a) => a.type.startsWith('comment.'))
    .reverse()
    .map((a) => [a.type, a.payload]);
const changedEvents = () => events.filter((e) => e.type === 'comment.changed');
const mentionRows = (commentId: string) =>
  opened.sqlite
    .prepare('SELECT target_kind, target_id, target_name FROM comment_mentions WHERE comment_id = ? ORDER BY rowid')
    .all(commentId);

describe('comments service', () => {
  it('adds a comment as an agent or a human, with author columns, no updatedAt bump and one comment.changed', () => {
    const { project, task, agent, actor, karolU } = setup();
    const updatedAt = svc.tasks.get(task.id)!.updatedAt;
    const { comment, unresolved } = svc.comments.add(task.id, { body: 'Looks good' }, actor);
    expect(comment).toMatchObject({
      taskId: task.id,
      body: 'Looks good',
      agentId: agent.id,
      agentName: agent.name,
      userId: null,
      userName: null,
      editedAt: null,
      deletedAt: null,
      mentions: [],
    });
    expect(unresolved).toEqual([]);
    expect(changedEvents()).toEqual([{ type: 'comment.changed', projectId: project.id, taskId: task.id }]);

    const human = runAsUser(karolU, () => svc.comments.add(task.id, { body: 'Thanks' })).comment;
    expect(human).toMatchObject({ agentId: null, agentName: null, userId: karolU.id, userName: 'Karol Lukaszuk' });
    expect(changedEvents()).toHaveLength(2);
    expect(svc.tasks.get(task.id)!.updatedAt).toBe(updatedAt);
    expect(commentActivity(project.id)).toEqual([
      ['comment.added', { commentId: comment.id, excerpt: 'Looks good', mentions: [] }],
      ['comment.added', { commentId: human.id, excerpt: 'Thanks', mentions: [] }],
    ]);
  });

  it('lists newest first with deleted placeholders, pages by beforeId and counts not-deleted ones', () => {
    const { task, actor } = setup();
    const ids = Array.from({ length: 5 }, (_, i) => svc.comments.add(task.id, { body: `c${i}` }, actor).comment.id);
    svc.comments.remove(ids[2]!, actor);
    const first = svc.comments.list(task.id, { limit: 2 });
    expect(first.total).toBe(4);
    expect(first.comments.map((c) => c.body)).toEqual(['c4', 'c3']);
    const second = svc.comments.list(task.id, { limit: 2, beforeId: first.comments[1]!.id });
    expect(second.comments.map((c) => [c.id, c.body, c.deletedAt !== null])).toEqual([
      [ids[2], '', true],
      [ids[1], 'c1', false],
    ]);
    expect(svc.comments.list(task.id, { beforeId: ids[0]! }).comments).toEqual([]);
    expect(() => svc.comments.list(task.id, { beforeId: 'nope' })).toThrow(new NotFoundError('Comment', 'nope'));
  });

  it('embeds the newest not-deleted comments oldest first in TaskDetail', () => {
    const { task, actor } = setup();
    expect(svc.tasks.get(task.id)).toMatchObject({ comments: [], commentsTotal: 0 });
    const ids = Array.from(
      { length: COMMENTS_IN_DETAIL + 2 },
      (_, i) => svc.comments.add(task.id, { body: `c${i}` }, actor).comment.id,
    );
    svc.comments.remove(ids.at(-1)!, actor);
    const detail = svc.tasks.get(task.id)!;
    expect(detail.commentsTotal).toBe(COMMENTS_IN_DETAIL + 1);
    expect(detail.comments.map((c) => c.body)).toEqual(
      Array.from({ length: COMMENTS_IN_DETAIL }, (_, i) => `c${i + 1}`),
    );
  });

  it('resolves mentions of users and agents (spaces, slashes, same name, email, code), drops the author', () => {
    const { project, task, agent, bot2, karol, ola, actor } = setup();
    const twin = svc.agents.register({ name: 'Ola', project: 'demo' }).agent;
    const body =
      '@Karol Lukaszuk, ping @claude-code-3f2a/sub-1 and @reviewer. Also @ola; mail a@reviewer.com, `@Boss` and @nobody!';
    const { comment, unresolved } = svc.comments.add(task.id, { body }, actor);
    expect(comment.mentions).toEqual([
      { kind: 'user', id: karol.id, name: 'Karol Lukaszuk' },
      { kind: 'agent', id: bot2.id, name: 'reviewer' },
      { kind: 'user', id: ola.id, name: 'Ola' },
      { kind: 'agent', id: twin.id, name: 'Ola' },
    ]);
    expect(comment.mentions.map((m) => m.id)).not.toContain(agent.id);
    expect(unresolved).toEqual(['@nobody']);
    expect(mentionRows(comment.id)).toHaveLength(4);
    expect(svc.comments.list(task.id).comments[0]!.mentions).toEqual(comment.mentions);

    const [added, mentioned] = commentActivity(project.id);
    expect(added).toEqual([
      'comment.added',
      { commentId: comment.id, excerpt: commentExcerpt(body), mentions: comment.mentions },
    ]);
    expect(mentioned).toEqual([
      'comment.mentioned',
      { commentId: comment.id, excerpt: commentExcerpt(body), mentions: comment.mentions },
    ]);
  });

  it('skips removed agents, deactivated users and users who cannot see the project', () => {
    const { project, task, bot2, ola, actor } = setup();
    svc.users.update(ola.id, { active: false });
    opened.sqlite.prepare("UPDATE agents SET removed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(bot2.id);
    opened.sqlite.prepare("UPDATE projects SET visibility = 'restricted' WHERE id = ?").run(project.id);
    const { comment, unresolved } = svc.comments.add(task.id, { body: '@Ola @reviewer @Karol Lukaszuk @Boss' }, actor);
    expect(comment.mentions.map((m) => m.name)).toEqual(['Boss']);
    expect(unresolved).toEqual(['@Ola', '@reviewer', '@Karol']);
    expect(svc.comments.mentionables(project.id).map((m) => m.name)).toEqual(['Boss', 'claude-code-3f2a/sub-1']);
  });

  it('records a hinted comment.mentioned with the excerpt and the mentioned user ids', () => {
    const { task, karol, actor } = setup();
    const long = `@Karol Lukaszuk @reviewer ${'x'.repeat(400)}`;
    svc.comments.add(task.id, { body: long }, actor);
    const hinted = events.filter((e) => e.type === 'activity.added' && e.activity?.type === 'comment.mentioned');
    expect(hinted).toHaveLength(1);
    const hint = hinted[0]!.activity!;
    expect(hint.mentionedUserIds).toEqual([karol.id]);
    expect(hint.comment).toBe(commentExcerpt(long));
    expect(hint.comment!.length).toBe(COMMENT_EXCERPT_MAX);
    expect(hint.title).toBe('Fix login');
    expect(events.filter((e) => e.type === 'activity.added' && e.activity?.type === 'comment.added')).toEqual([]);
  });

  it('sends each mentioned agent one direct message from the author, never to the author itself', () => {
    const { project, task, agent, bot2, actor, karolU } = setup();
    svc.comments.add(task.id, { body: '@reviewer please check, @reviewer! and me @claude-code-3f2a/sub-1' }, actor);
    const dms = svc.messages.listForProject(project.id);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({ fromAgentId: agent.id, toAgentId: bot2.id });
    expect(dms[0]!.text).toBe(
      mentionMessageText(
        agent.name,
        task.id,
        'Fix login',
        '@reviewer please check, @reviewer! and me @claude-code-3f2a/sub-1',
        svc.comments.list(task.id).comments[0]!.id,
      ),
    );
    expect(dms[0]!.text).toMatch(
      /^You were mentioned by claude-code-3f2a\/sub-1 in a comment on task #\S+ "Fix login": @reviewer please check/,
    );
    expect(dms[0]!.text).toMatch(
      /Reply with add_comment \(taskId \S+, replyTo \S+\); list_comments shows the thread\.$/,
    );

    // A human author: null sender, both agents notified.
    runAsUser(karolU, () => svc.comments.add(task.id, { body: '@reviewer and @claude-code-3f2a/sub-1' }));
    const human = svc.messages.listForProject(project.id).filter((m) => m.fromAgentId === null);
    expect(human.map((m) => m.toAgentId).sort()).toEqual([agent.id, bot2.id].sort());
    expect(human[0]!.text).toMatch(/^You were mentioned by Karol Lukaszuk /);
    expect(mentionMessageText('a', 't', 'T', 'y'.repeat(5000), 'c').length).toBeLessThanOrEqual(2000);
  });

  it('adds one-level replies to a top-level comment of the same task; the DM names the thread root', () => {
    const { project, task, actor, bot2, karolU } = setup();
    const root = runAsUser(karolU, () => svc.comments.add(task.id, { body: 'Question' })).comment;
    expect(root.parentCommentId).toBeNull();
    const reply = svc.comments.add(task.id, { body: 'Answer', parentCommentId: root.id }, actor).comment;
    expect(reply.parentCommentId).toBe(root.id);
    expect(svc.comments.list(task.id).comments.map((c) => c.parentCommentId)).toEqual([root.id, null]);
    expect(commentActivity(project.id).at(-1)).toEqual([
      'comment.added',
      { commentId: reply.id, excerpt: 'Answer', mentions: [], parentCommentId: root.id },
    ]);

    // A mention inside a reply: the DM asks to reply to the root.
    runAsUser(karolU, () => svc.comments.add(task.id, { body: '@reviewer see', parentCommentId: root.id }));
    const dm = svc.messages.listForProject(project.id).find((m) => m.toAgentId === bot2.id)!;
    expect(dm.text).toContain(`replyTo ${root.id})`);

    // Deeper, cross-task, deleted and unknown parents are refused.
    expect(() => svc.comments.add(task.id, { body: 'x', parentCommentId: reply.id }, actor)).toThrow(
      /is a reply; reply to its thread/,
    );
    const other = svc.tasks.create({ projectId: project.id, title: 'Other' });
    expect(() => svc.comments.add(other.id, { body: 'x', parentCommentId: root.id }, actor)).toThrow(ConflictError);
    expect(() => svc.comments.add(task.id, { body: 'x', parentCommentId: 'nope' }, actor)).toThrow(NotFoundError);
    runAsUser(karolU, () => svc.comments.remove(root.id));
    expect(() => svc.comments.add(task.id, { body: 'x', parentCommentId: root.id }, actor)).toThrow(
      'Cannot reply to a deleted comment',
    );
  });

  it('edits own comments only, notifies only added mentions and keeps removed mention rows', () => {
    const { project, task, bot2, karol, actor, karolU } = setup();
    const { comment } = svc.comments.add(task.id, { body: 'hi @reviewer' }, actor);
    events.length = 0;
    const msgs = () => svc.messages.listForProject(project.id).length;
    expect(msgs()).toBe(1);

    expect(() => svc.comments.edit(comment.id, { body: 'x' }, { agentId: bot2.id })).toThrow(
      new ConflictError('Only the author can edit a comment'),
    );
    expect(() => runAsUser(karolU, () => svc.comments.edit(comment.id, { body: 'x' }))).toThrow(ConflictError);

    const edited = svc.comments.edit(comment.id, { body: 'hi @Karol Lukaszuk (was @reviewer)' }, actor);
    expect(edited.body).toBe('hi @Karol Lukaszuk (was @reviewer)');
    expect(edited.editedAt).not.toBeNull();
    expect(msgs()).toBe(1);
    expect(changedEvents()).toHaveLength(1);
    const after = commentActivity(project.id).slice(-2);
    expect(after).toEqual([
      [
        'comment.edited',
        {
          commentId: comment.id,
          excerpt: 'hi @Karol Lukaszuk (was @reviewer)',
          addedMentions: [{ kind: 'user', id: karol.id, name: 'Karol Lukaszuk' }],
        },
      ],
      [
        'comment.mentioned',
        {
          commentId: comment.id,
          excerpt: 'hi @Karol Lukaszuk (was @reviewer)',
          mentions: [{ kind: 'user', id: karol.id, name: 'Karol Lukaszuk' }],
        },
      ],
    ]);

    svc.comments.edit(comment.id, { body: 'no mentions now' }, actor);
    expect(mentionRows(comment.id)).toHaveLength(2);
    expect(commentActivity(project.id).at(-1)).toEqual([
      'comment.edited',
      { commentId: comment.id, excerpt: 'no mentions now', addedMentions: [] },
    ]);
    // An unchanged body is a no-op.
    const n = commentActivity(project.id).length;
    svc.comments.edit(comment.id, { body: 'no mentions now' }, actor);
    expect(commentActivity(project.id)).toHaveLength(n);

    // Humans edit their own; the anonymous owner is its own author.
    const mine = runAsUser(karolU, () => svc.comments.add(task.id, { body: 'a' })).comment;
    expect(runAsUser(karolU, () => svc.comments.edit(mine.id, { body: 'b' })).body).toBe('b');
    expect(() => svc.comments.edit(mine.id, { body: 'c' })).toThrow(ConflictError);
    expect(() => svc.comments.edit(mine.id, { body: 'c' }, actor)).toThrow(ConflictError);
    const anon = svc.comments.add(task.id, { body: 'anon' }).comment;
    expect(svc.comments.edit(anon.id, { body: 'anon 2' }).body).toBe('anon 2');
    expect(() => svc.comments.edit('nope', { body: 'x' }, actor)).toThrow(new NotFoundError('Comment', 'nope'));
  });

  it('lets the anonymous local owner delete any human comment as admin', () => {
    const { project, task, actor, karolU } = setup();
    const { comment } = runAsUser(karolU, () => svc.comments.add(task.id, { body: 'hi' }));
    expect(svc.comments.remove(comment.id).deletedAt).not.toBeNull();
    expect(commentActivity(project.id).at(-1)).toEqual(['comment.deleted', { commentId: comment.id, byAdmin: true }]);
    const byAgent = svc.comments.add(task.id, { body: 'bot' }, actor).comment;
    expect(() => svc.comments.remove(byAgent.id, { agentId: 'someone-else' })).toThrow(ConflictError);
  });

  it('deletes softly by the author or an admin, then refuses edits; a second delete is a no-op', () => {
    const { project, task, bot2, actor, olaU, bossU } = setup();
    const { comment } = svc.comments.add(task.id, { body: 'hello @reviewer' }, actor);
    expect(() => svc.comments.remove(comment.id, { agentId: bot2.id })).toThrow(
      new ConflictError('Only the author or an admin can delete a comment'),
    );
    expect(() => runAsUser(olaU, () => svc.comments.remove(comment.id))).toThrow(ConflictError);
    events.length = 0;
    const removed = runAsUser(bossU, () => svc.comments.remove(comment.id));
    expect(removed).toMatchObject({ body: '', mentions: [] });
    expect(removed.deletedAt).not.toBeNull();
    expect(mentionRows(comment.id)).toHaveLength(1);
    expect(changedEvents()).toHaveLength(1);
    expect(commentActivity(project.id).at(-1)).toEqual(['comment.deleted', { commentId: comment.id, byAdmin: true }]);
    expect(() => svc.comments.edit(comment.id, { body: 'x' }, actor)).toThrow(new ConflictError('Comment is deleted'));

    const n = commentActivity(project.id).length;
    svc.comments.remove(comment.id, actor);
    expect(commentActivity(project.id)).toHaveLength(n);

    const own = svc.comments.add(task.id, { body: 'mine' }, actor).comment;
    svc.comments.remove(own.id, actor);
    expect(commentActivity(project.id).at(-1)).toEqual(['comment.deleted', { commentId: own.id, byAdmin: false }]);
    expect(svc.comments.get(own.id)).toMatchObject({ body: '', mentions: [] });
  });

  it('answers 404 for a trashed or unknown task', () => {
    const { task, actor } = setup();
    const { comment } = svc.comments.add(task.id, { body: 'x' }, actor);
    svc.tasks.delete(task.id);
    expect(() => svc.comments.add(task.id, { body: 'y' }, actor)).toThrow(NotFoundError);
    expect(() => svc.comments.list(task.id)).toThrow(NotFoundError);
    expect(() => svc.comments.edit(comment.id, { body: 'z' }, actor)).toThrow(NotFoundError);
    expect(() => svc.comments.remove(comment.id, actor)).toThrow(NotFoundError);
    expect(() => svc.comments.add('nope', { body: 'y' }, actor)).toThrow(new NotFoundError('Task', 'nope'));
    // The trash view still embeds them.
    expect(svc.tasks.get(task.id, { includeDeleted: true })!.commentsTotal).toBe(1);
  });

  it('lists mentionables: active users then agents, live first, with details', () => {
    const { project, agent, bot2 } = setup();
    opened.sqlite.prepare("UPDATE agents SET stale_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(agent.id);
    expect(svc.comments.mentionables(project.id)).toEqual([
      { kind: 'user', id: expect.any(String), name: 'Boss', detail: 'admin' },
      { kind: 'user', id: expect.any(String), name: 'Karol Lukaszuk', detail: 'member' },
      { kind: 'user', id: expect.any(String), name: 'Ola', detail: 'member' },
      { kind: 'agent', id: bot2.id, name: 'reviewer', detail: null },
      { kind: 'agent', id: agent.id, name: agent.name, detail: 'stale' },
    ]);
    expect(() => svc.comments.mentionables('nope')).toThrow(new NotFoundError('Project', 'nope'));
  });
});
