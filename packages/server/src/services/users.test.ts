import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createContext } from './context.js';
import { createServices, runAsUser, type Services } from './index.js';
import { createUsersService, hashToken, maskUser, USER_SEEN_THROTTLE_MS } from './users.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let db: ReturnType<typeof openDb>['db'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  db = opened.db;
  svc = createServices(opened.db, new EventBus());
});

afterEach(() => sqlite.close());

const SERVER_TOKEN = 'server-token-abcdefghijklmnop';

describe('users service', () => {
  it('creates users with a one-time token stored only as its hash; names are unique case-insensitively', () => {
    const { user, token, loginPath } = svc.users.create({ name: 'Ola', role: 'member' });
    expect(user).toMatchObject({
      name: 'Ola',
      role: 'member',
      isBootstrap: false,
      lastSeenAt: null,
      deactivatedAt: null,
    });
    expect(user).not.toHaveProperty('tokenHash');
    expect(loginPath).toBe(`/#token=${encodeURIComponent(token)}`);
    const stored = sqlite.prepare('SELECT token_hash FROM users WHERE id = ?').pluck().get(user.id);
    expect(stored).toBe(hashToken(token));
    expect(() => svc.users.create({ name: 'ola' })).toThrow(ConflictError);
    expect(svc.users.create({ name: 'Bartek' }).user.role).toBe('member');
    expect(svc.users.list().map((u) => u.name)).toEqual(['Bartek', 'Ola']);
  });

  it('authenticate: only active users; lastSeenAt is throttled', () => {
    let t = Date.parse('2026-10-12T10:00:00.000Z');
    const users = createUsersService(createContext(db, new EventBus()), { now: () => t });
    const { user, token } = users.create({ name: 'Ola', role: 'viewer' });
    expect(users.authenticate('nope')).toBeNull();
    expect(users.authenticate(token)).toEqual({ id: user.id, name: 'Ola', role: 'viewer' });
    expect(users.get(user.id)?.lastSeenAt).toBe('2026-10-12T10:00:00.000Z');
    t += USER_SEEN_THROTTLE_MS / 2;
    users.authenticate(token);
    expect(users.get(user.id)?.lastSeenAt).toBe('2026-10-12T10:00:00.000Z');
    t += USER_SEEN_THROTTLE_MS;
    users.authenticate(token);
    expect(users.get(user.id)?.lastSeenAt).toBe(new Date(t).toISOString());
    users.update(user.id, { active: false });
    expect(users.authenticate(token)).toBeNull();
    users.update(user.id, { active: true });
    expect(users.authenticate(token)).not.toBeNull();
  });

  it('issueToken rotates the token (the old one stops working)', () => {
    const { user, token } = svc.users.create({ name: 'Ola' });
    const next = svc.users.issueToken(user.id);
    expect(next.token).not.toBe(token);
    expect(svc.users.authenticate(token)).toBeNull();
    expect(svc.users.authenticate(next.token)?.id).toBe(user.id);
    expect(() => svc.users.issueToken('missing')).toThrow(NotFoundError);
  });

  it('identify: like authenticate but never writes lastSeenAt', () => {
    const { user, token } = svc.users.create({ name: 'Ola', role: 'viewer' });
    expect(svc.users.identify(token)).toEqual({ id: user.id, name: 'Ola', role: 'viewer' });
    expect(svc.users.get(user.id)?.lastSeenAt).toBeNull();
    expect(svc.users.identify('nope')).toBeNull();
    svc.users.update(user.id, { active: false });
    expect(svc.users.identify(token)).toBeNull();
  });

  it('onChange fires after a committed update / issueToken / ensureBootstrap, not for a no-op or a refused change', () => {
    const seen: string[] = [];
    const off = svc.users.onChange((id) => seen.push(id));
    const { user } = svc.users.create({ name: 'Ola' });
    expect(seen).toEqual([]);
    svc.users.update(user.id, {});
    expect(seen).toEqual([]);
    svc.users.update(user.id, { role: 'viewer' });
    svc.users.update(user.id, { active: false });
    svc.users.issueToken(user.id);
    expect(seen).toEqual([user.id, user.id, user.id]);
    const boot = svc.users.ensureBootstrap(SERVER_TOKEN); // a new user: no session to re-check
    expect(seen).toHaveLength(3);
    svc.users.ensureBootstrap(`${SERVER_TOKEN}-2`); // the token moves
    expect(seen).toEqual([user.id, user.id, user.id, boot.id]);
    expect(() => svc.users.update(boot.id, { active: false })).toThrow(ConflictError);
    expect(() => svc.users.issueToken(boot.id)).toThrow(InvalidInputError);
    expect(seen).toHaveLength(4);
    off();
    svc.users.update(user.id, { active: true });
    expect(seen).toHaveLength(4);
  });

  it('ensureBootstrap: the server token becomes the first admin, idempotently, and follows a new token', () => {
    const boot = svc.users.ensureBootstrap(SERVER_TOKEN);
    expect(boot).toMatchObject({ name: 'admin', role: 'admin', isBootstrap: true });
    expect(svc.users.ensureBootstrap(SERVER_TOKEN).id).toBe(boot.id);
    expect(svc.users.authenticate(SERVER_TOKEN)?.id).toBe(boot.id);
    const rotated = svc.users.ensureBootstrap(`${SERVER_TOKEN}-2`);
    expect(rotated.id).toBe(boot.id);
    expect(svc.users.authenticate(SERVER_TOKEN)).toBeNull();
    expect(svc.users.list()).toHaveLength(1);
    expect(() => svc.users.issueToken(boot.id)).toThrow(InvalidInputError);
  });

  it('ensureBootstrap picks a free name when "admin" is taken', () => {
    svc.users.create({ name: 'Admin', role: 'member' });
    expect(svc.users.ensureBootstrap(SERVER_TOKEN).name).toBe('admin-2');
  });

  it('the bootstrap user and the last active admin keep the role and stay active', () => {
    const boot = svc.users.ensureBootstrap(SERVER_TOKEN);
    expect(() => svc.users.update(boot.id, { role: 'member' })).toThrow(ConflictError);
    expect(() => svc.users.update(boot.id, { active: false })).toThrow(ConflictError);
    expect(svc.users.update(boot.id, { name: 'Karol' }).name).toBe('Karol');

    const other = svc.users.create({ name: 'Ola', role: 'admin' }).user;
    expect(svc.users.update(other.id, { role: 'member' }).role).toBe('member');
  });

  it('without a bootstrap user the last active admin cannot be demoted or deactivated', () => {
    const solo = svc.users.create({ name: 'solo', role: 'admin' }).user;
    expect(() => svc.users.update(solo.id, { role: 'viewer' })).toThrow(/one active admin/);
    expect(() => svc.users.update(solo.id, { active: false })).toThrow(/one active admin/);
    svc.users.create({ name: 'second', role: 'admin' });
    expect(svc.users.update(solo.id, { active: false }).deactivatedAt).not.toBeNull();
  });

  it('resolveActive: case-insensitive, deactivated users and unknown names fail with the valid names', () => {
    const { user } = svc.users.create({ name: 'Ola' });
    svc.users.create({ name: 'Bartek' });
    expect(svc.users.resolveActive('OLA').id).toBe(user.id);
    svc.users.update(user.id, { active: false });
    expect(() => svc.users.resolveActive('Ola')).toThrow(/active users: Bartek/);
    expect(svc.users.activeNames()).toEqual(['Bartek']);
  });
});

describe('attribution to the request user', () => {
  it('activity, note entries, messages and answers of a human carry the user; agent writes do not', () => {
    const { agent, project } = svc.agents.register({ name: 'bot', project: 'demo' });
    const actor = { agentId: agent.id };
    const task = svc.tasks.create({ projectId: project.id, title: 'T' }, actor);
    const { user } = svc.users.create({ name: 'Ola' });
    const ola = { id: user.id, name: 'Ola', role: user.role };

    const q = svc.questions.ask(task.id, { question: 'Which?', toUser: 'ola' }, actor);
    expect(q).toMatchObject({ toUserId: user.id, toUserName: 'Ola', answeredByUserId: null });
    expect(() => svc.questions.ask(task.id, { question: 'x', toUser: 'nobody' }, actor)).toThrow(/active users: Ola/);

    runAsUser(ola, () => {
      const answered = svc.questions.answer(q.id, { answer: 'A' });
      expect(answered).toMatchObject({ answeredByAgentId: null, answeredByUserId: user.id, answeredByUserName: 'Ola' });
      const message = svc.messages.post({ projectId: project.id, text: 'hi' });
      expect(message).toMatchObject({ fromAgentId: null, fromUserId: user.id, fromName: 'Ola' });
      svc.tasks.addNote(task.id, { text: 'human note' });
      // An agent acting inside a user's request stays the agent.
      svc.tasks.addNote(task.id, { text: 'agent note' }, actor);
    });

    const entries = svc.noteEntries.list(task.id).entries;
    expect(entries.map((e) => [e.body, e.agentName, e.userName])).toEqual([
      ['agent note', 'bot', null],
      ['human note', null, 'Ola'],
    ]);
    const answeredRow = svc.activity.listForTask(task.id).find((a) => a.type === 'question.answered');
    expect(answeredRow).toMatchObject({ agentId: null, userId: user.id, userName: 'Ola' });
    const asked = svc.activity.listForTask(task.id).find((a) => a.type === 'question.asked');
    expect(asked).toMatchObject({ agentName: 'bot', userId: null });
    expect(asked?.payload).toMatchObject({ toUserId: user.id, toUserName: 'Ola' });
  });

  it('documents, document versions, decisions, notes versions and handoffs of a human carry the user', () => {
    const { agent, project } = svc.agents.register({ name: 'bot', project: 'demo' });
    const actor = { agentId: agent.id };
    const task = svc.tasks.create({ projectId: project.id, title: 'T' }, actor);
    const { user } = svc.users.create({ name: 'Ola' });
    const ola = { id: user.id, name: 'Ola', role: user.role };

    const doc = runAsUser(ola, () => svc.documents.attach(task.id, { name: 'spec.md', content: 'v1' }));
    expect(doc).toMatchObject({ agentId: null, userId: user.id, userName: 'Ola' });
    // The agent's v2 moves Ola's v1 into the versions, with her name.
    runAsUser(ola, () => svc.documents.attach(task.id, { name: 'spec.md', content: 'v2' }, actor));
    expect(svc.documents.versions(doc.id).map((v) => [v.version, v.agentName, v.userName])).toEqual([
      [2, 'bot', null],
      [1, null, 'Ola'],
    ]);
    expect(svc.documents.get(doc.id, 1)).toMatchObject({ userId: user.id, userName: 'Ola' });

    const decision = runAsUser(ola, () => svc.decisions.create(project.id, { title: 'D', decision: 'Do it' }));
    expect(decision).toMatchObject({ agentId: null, userId: user.id, userName: 'Ola' });
    expect(svc.decisions.propose({ projectId: project.id, title: 'P', decision: 'Maybe' }, actor)).toMatchObject({
      userId: null,
    });

    svc.tasks.update(task.id, { notes: 'first' }, actor);
    runAsUser(ola, () => {
      svc.tasks.update(task.id, { notes: 'second' });
      svc.tasks.update(task.id, { summary: { changed: 'Did it' } });
    });
    expect(svc.noteVersions.list(task.id)[0]).toMatchObject({
      body: 'first',
      agentId: null,
      userId: user.id,
      userName: 'Ola',
    });
    expect(svc.tasks.get(task.id).summary).toMatchObject({ agentId: null, userId: user.id, userName: 'Ola' });
    expect(svc.tasks.recentHandoffs(project.id, 5)[0]).toMatchObject({
      taskId: task.id,
      agentName: null,
      userName: 'Ola',
    });
    svc.tasks.update(task.id, { summary: { changed: 'Agent did it' } }, actor);
    expect(svc.tasks.recentHandoffs(project.id, 5)[0]).toMatchObject({ agentName: 'bot', userName: null });
    expect(svc.tasks.get(task.id).summary).toMatchObject({ agentName: 'bot', userId: null, userName: null });
  });

  it('register_agent lists the active user names', () => {
    svc.users.create({ name: 'Ola' });
    const off = svc.users.create({ name: 'Zed' }).user;
    svc.users.update(off.id, { active: false });
    expect(svc.agents.register({ name: 'bot', project: 'demo' }).users).toEqual(['Ola']);
  });
});

describe('users email', () => {
  it('create with an address, update / clear it, maskUser hides it from other members', () => {
    const { user } = svc.users.create({ name: 'Ola', email: 'ola@example.com' });
    expect(user.email).toBe('ola@example.com');
    expect(svc.users.create({ name: 'Bob' }).user.email).toBeNull();
    expect(svc.users.update(user.id, { email: 'new@example.com' }).email).toBe('new@example.com');
    expect(svc.users.update(user.id, { name: 'Ola2' }).email).toBe('new@example.com');
    const other = { id: 'x', name: 'X', role: 'member' as const };
    expect(maskUser(user, other).email).toBeNull();
    expect(maskUser(user, { ...other, role: 'admin' }).email).toBe('ola@example.com');
    expect(maskUser(user, { ...other, id: user.id }).email).toBe('ola@example.com');
    expect(maskUser(user, null).email).toBe('ola@example.com');
    expect(svc.users.setEmail(user.id, null).email).toBeNull();
  });
});
