import type { ServerEvent, UserRole } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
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
  const { agent, project } = svc.agents.register({ name: 'main', project: 'demo' });
  const bot2 = svc.agents.register({ name: 'reviewer', project: 'demo' }).agent;
  const outsider = svc.agents.register({ name: 'stranger', project: 'other' }).agent;
  const karol = asUser(svc.users.create({ name: 'Karol', role: 'member' }).user);
  const task = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
  const comment = runAsUser(karol, () => svc.comments.add(task.id, { body: 'Hello' })).comment;
  events.length = 0;
  return { agent, bot2, outsider, project, task, karol, comment };
};

const reactionActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 100)
    .filter((a) => a.type === 'reaction.toggled')
    .reverse()
    .map((a) => [a.taskId, a.agentId, a.payload]);

describe('reactions service', () => {
  it('toggles a reaction on a comment per author, with counts, mine, names, activity and comment.changed', () => {
    const { agent, bot2, project, task, karol, comment } = setup();
    const first = svc.reactions.toggle('comment', comment.id, '👍', { agentId: agent.id });
    expect(first).toEqual({
      targetKind: 'comment',
      targetId: comment.id,
      emoji: '👍',
      added: true,
      reactions: [{ emoji: '👍', count: 1, mine: true, by: ['main'] }],
    });
    svc.reactions.toggle('comment', comment.id, '👍', { agentId: bot2.id });
    runAsUser(karol, () => svc.reactions.toggle('comment', comment.id, '👀'));

    // Karol's view: two 👍 (not his), his 👀; emoji order follows REACTION_EMOJIS.
    const seen = runAsUser(karol, () => svc.comments.list(task.id).comments[0]!.reactions);
    expect(seen).toEqual([
      { emoji: '👍', count: 2, mine: false, by: ['main', 'reviewer'] },
      { emoji: '👀', count: 1, mine: true, by: ['Karol'] },
    ]);
    // An agent's view over list (MCP passes the actor).
    expect(svc.comments.list(task.id, {}, { agentId: bot2.id }).comments[0]!.reactions[0]!.mine).toBe(true);
    // TaskDetail embeds them too.
    expect(runAsUser(karol, () => svc.tasks.get(task.id)!.comments[0]!.reactions)).toHaveLength(2);

    // Toggle again removes.
    const removed = svc.reactions.toggle('comment', comment.id, '👍', { agentId: agent.id });
    expect(removed.added).toBe(false);
    expect(removed.reactions).toEqual([
      { emoji: '👍', count: 1, mine: false, by: ['reviewer'] },
      { emoji: '👀', count: 1, mine: false, by: ['Karol'] },
    ]);

    expect(reactionActivity(project.id)).toEqual([
      [task.id, agent.id, { targetKind: 'comment', targetId: comment.id, emoji: '👍', added: true }],
      [task.id, bot2.id, { targetKind: 'comment', targetId: comment.id, emoji: '👍', added: true }],
      [task.id, null, { targetKind: 'comment', targetId: comment.id, emoji: '👀', added: true }],
      [task.id, agent.id, { targetKind: 'comment', targetId: comment.id, emoji: '👍', added: false }],
    ]);
    expect(events.filter((e) => e.type === 'comment.changed')).toHaveLength(4);
  });

  it('reacts on messages (listed with the project messages) and emits message.changed', () => {
    const { agent, bot2, project, karol } = setup();
    const posted = svc.messages.post({ projectId: project.id, text: 'Merged AWM-1' }, { agentId: agent.id });
    runAsUser(karol, () => svc.reactions.toggle('message', posted.id, '✅'));
    svc.reactions.toggle('message', posted.id, '✅', { agentId: bot2.id });
    const listed = runAsUser(karol, () => svc.messages.listForProject(project.id))[0]!;
    expect(listed.reactions).toEqual([{ emoji: '✅', count: 2, mine: true, by: ['Karol', 'reviewer'] }]);
    expect(events.filter((e) => e.type === 'message.changed').length).toBeGreaterThanOrEqual(2);
    expect(reactionActivity(project.id)[0]).toEqual([
      null,
      null,
      { targetKind: 'message', targetId: posted.id, emoji: '✅', added: true },
    ]);
  });

  it('refuses agents of other projects, direct messages of other agents, deleted comments and unknown targets', () => {
    const { agent, bot2, outsider, project, karol, comment } = setup();
    expect(() => svc.reactions.toggle('comment', comment.id, '👍', { agentId: outsider.id })).toThrow(ConflictError);
    const dm = svc.messages.post({ projectId: project.id, text: 'psst', toAgentId: bot2.id }, { agentId: agent.id });
    const third = svc.agents.register({ name: 'third', project: 'demo' }).agent;
    expect(() => svc.reactions.toggle('message', dm.id, '👍', { agentId: third.id })).toThrow(NotFoundError);
    expect(svc.reactions.toggle('message', dm.id, '👍', { agentId: bot2.id }).added).toBe(true);
    expect(() => svc.reactions.toggle('message', 'nope', '👍', { agentId: agent.id })).toThrow(NotFoundError);
    expect(() => svc.reactions.toggle('comment', comment.id, '👍', { via: 'mcp' })).toThrow('react needs your agentId');
    runAsUser(karol, () => svc.comments.remove(comment.id));
    expect(() => svc.reactions.toggle('comment', comment.id, '👍', { agentId: agent.id })).toThrow(
      'Comment is deleted',
    );
  });

  it('drops the reactions of a deleted message (trigger) and keeps one row per anonymous owner', () => {
    const { agent, project, comment } = setup();
    svc.reactions.toggle('comment', comment.id, '👎');
    expect(svc.reactions.toggle('comment', comment.id, '👎').added).toBe(false);
    const posted = svc.messages.post({ projectId: project.id, text: 'hi' }, { agentId: agent.id });
    svc.reactions.toggle('message', posted.id, '👀');
    opened.sqlite.prepare('DELETE FROM messages WHERE id = ?').run(posted.id);
    expect(opened.sqlite.prepare('SELECT count(*) AS n FROM reactions').get()).toEqual({ n: 0 });
  });
});
