import { INVITE_TTL_MS, type User } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type RequestUser, runAsUser, type Services } from './index.js';
import { INVITE_CONFLICT } from './invites.js';
import { hashToken } from './users.js';

const T0 = Date.parse('2026-10-13T10:00:00.000Z');
let t = T0;
let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  t = T0;
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  svc = createServices(opened.db, new EventBus(), { invites: { now: () => t } });
});

afterEach(() => sqlite.close());

const asUser = (u: User): RequestUser => ({ id: u.id, name: u.name, role: u.role });
const mkUser = (name: string, role: User['role'] = 'member') => svc.users.create({ name, role }).user;
const inviteActivity = () =>
  sqlite
    .prepare(
      `SELECT project_id AS projectId, type, user_name AS userName, payload FROM activity WHERE type IN ('user.invited', 'invite.accepted') ORDER BY rowid`,
    )
    .all() as Array<{ projectId: string; type: string; userName: string | null; payload: string }>;

/** A restricted project owned by Olga, an open one, plus an admin and a plain member. */
function setup() {
  const owner = mkUser('Olga');
  const admin = mkUser('Ada', 'admin');
  const member = mkUser('Marek');
  const secret = runAsUser(asUser(owner), () => svc.projects.create({ name: 'secret' }));
  svc.access.setVisibility(secret.id, 'restricted');
  const open = svc.projects.create({ name: 'public' });
  return { owner, admin, member, secret, open };
}

describe('invites service', () => {
  it('create: stores only the token hash, 7-day expiry, link path; admin may invite unscoped', () => {
    const { admin } = setup();
    const res = runAsUser(asUser(admin), () => svc.invites.create({ role: 'viewer', email: 'ola@example.com' }));
    expect(res.linkPath).toBe(`/invite/${res.token}`);
    expect(res.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.invite).toMatchObject({
      role: 'viewer',
      projectIds: [],
      projects: [],
      email: 'ola@example.com',
      createdBy: { id: admin.id, name: 'Ada' },
      createdAt: new Date(T0).toISOString(),
      expiresAt: new Date(T0 + INVITE_TTL_MS).toISOString(),
      usedAt: null,
      status: 'pending',
    });
    const stored = sqlite.prepare('SELECT token_hash FROM invites WHERE id = ?').pluck().get(res.invite.id);
    expect(stored).toBe(hashToken(res.token));
    expect(JSON.stringify(sqlite.prepare('SELECT * FROM invites').all())).not.toContain(res.token);
    // Unscoped invites write no activity.
    expect(inviteActivity()).toEqual([]);
  });

  it('anonymous owner: createdBy null, any role; unknown project 404', () => {
    const res = svc.invites.create({ role: 'admin' });
    expect(res.invite.createdBy).toBeNull();
    expect(svc.invites.preview(res.token)).toMatchObject({
      status: 'pending',
      role: 'admin',
      invitedBy: null,
      projects: [],
    });
    expect(() => svc.invites.create({ projectIds: ['nope'] })).toThrow(NotFoundError);
  });

  it('accept: creates the user with the role, joins the projects, single use; activity per project', () => {
    const { owner, secret } = setup();
    const res = runAsUser(asUser(owner), () =>
      svc.invites.create({ role: 'viewer', projectIds: [secret.id, secret.id] }),
    );
    expect(res.invite.projectIds).toEqual([secret.id]);
    expect(svc.invites.preview(res.token)).toEqual({
      status: 'pending',
      role: 'viewer',
      invitedBy: 'Olga',
      expiresAt: new Date(T0 + INVITE_TTL_MS).toISOString(),
      projects: [{ name: 'secret' }],
      email: null,
    });
    t += 1000;
    const issued = svc.invites.accept(res.token, '  Nowy ');
    expect(issued.user).toMatchObject({ name: 'Nowy', role: 'viewer' });
    expect(issued.loginPath).toBe(`/#token=${encodeURIComponent(issued.token)}`);
    expect(svc.users.authenticate(issued.token)?.id).toBe(issued.user.id);
    expect(svc.access.get(secret.id, null).members.find((m) => m.userId === issued.user.id)?.role).toBe('member');
    expect(svc.access.canSeeProject(secret.id, asUser(issued.user))).toBe(true);

    const [listed] = svc.invites.list(null);
    expect(listed).toMatchObject({
      status: 'accepted',
      usedAt: new Date(T0 + 1000).toISOString(),
      usedByUserId: issued.user.id,
      usedByName: 'Nowy',
    });
    expect(svc.invites.preview(res.token).status).toBe('accepted');

    expect(() => svc.invites.accept(res.token, 'Drugi')).toThrow(new ConflictError(INVITE_CONFLICT.accepted));
    expect(svc.users.list().some((u) => u.name === 'Drugi')).toBe(false);

    const acts = inviteActivity();
    expect(acts.map((a) => [a.projectId, a.type])).toEqual([
      [secret.id, 'user.invited'],
      [secret.id, 'invite.accepted'],
    ]);
    expect(JSON.parse(acts[0]!.payload)).toEqual({ inviteId: res.invite.id, role: 'viewer', email: null });
    expect(acts[0]!.userName).toBe('Olga');
    expect(JSON.parse(acts[1]!.payload)).toEqual({ inviteId: res.invite.id, userId: issued.user.id, userName: 'Nowy' });
    expect(acts[1]!.userName).toBe('Nowy');
  });

  it('a taken name rolls back: no user, no membership, the invite stays pending', () => {
    const { owner, secret } = setup();
    const res = runAsUser(asUser(owner), () => svc.invites.create({ projectIds: [secret.id] }));
    const usersBefore = svc.users.list().length;
    expect(() => svc.invites.accept(res.token, 'olga')).toThrow(ConflictError);
    expect(svc.users.list()).toHaveLength(usersBefore);
    expect(svc.invites.preview(res.token).status).toBe('pending');
    expect(inviteActivity().filter((a) => a.type === 'invite.accepted')).toEqual([]);
    expect(svc.invites.accept(res.token, 'Nowa').user.name).toBe('Nowa');
  });

  it('unknown token 404 (without echoing it); expired invites 409', () => {
    expect(() => svc.invites.preview('nope-token')).toThrow(NotFoundError);
    expect(() => svc.invites.accept('nope-token', 'X')).toThrow(/^Invite not found: (?!.*nope-token)/);
    const res = svc.invites.create({});
    t = T0 + INVITE_TTL_MS;
    expect(svc.invites.preview(res.token).status).toBe('expired');
    expect(svc.invites.list(null)[0]!.status).toBe('expired');
    expect(() => svc.invites.accept(res.token, 'Late')).toThrow(new ConflictError(INVITE_CONFLICT.expired));
    expect(() => svc.invites.revoke(res.invite.id)).toThrow(new ConflictError(INVITE_CONFLICT.expired));
  });

  it('resend: rotates the token (old link 404), renews the expiry, records activity again; not for used / revoked', () => {
    const { open } = setup();
    const res = svc.invites.create({ projectIds: [open.id] });
    t = T0 + INVITE_TTL_MS + 5000;
    const again = svc.invites.resend(res.invite.id);
    expect(again.token).not.toBe(res.token);
    expect(again.invite).toMatchObject({
      id: res.invite.id,
      status: 'pending',
      expiresAt: new Date(t + INVITE_TTL_MS).toISOString(),
    });
    expect(() => svc.invites.preview(res.token)).toThrow(NotFoundError);
    expect(inviteActivity().filter((a) => a.type === 'user.invited')).toHaveLength(2);

    svc.invites.revoke(res.invite.id);
    expect(() => svc.invites.resend(res.invite.id)).toThrow(new ConflictError(INVITE_CONFLICT.revoked));
    const used = svc.invites.create({});
    svc.invites.accept(used.token, 'Used');
    expect(() => svc.invites.resend(used.invite.id)).toThrow(new ConflictError(INVITE_CONFLICT.accepted));
    expect(() => svc.invites.resend('missing')).toThrow(NotFoundError);
  });

  it('revoke: pending only; a revoked link answers 409 revoked', () => {
    const res = svc.invites.create({});
    const revoked = svc.invites.revoke(res.invite.id);
    expect(revoked).toMatchObject({ status: 'revoked', revokedAt: new Date(T0).toISOString() });
    expect(svc.invites.preview(res.token).status).toBe('revoked');
    expect(() => svc.invites.accept(res.token, 'X')).toThrow(new ConflictError(INVITE_CONFLICT.revoked));
    expect(() => svc.invites.revoke(res.invite.id)).toThrow(ConflictError);
  });

  it('owners invite only members / viewers into projects they own; plain members cannot invite', () => {
    const { owner, member, secret, open, admin } = setup();
    const o = asUser(owner);
    expect(svc.invites.canInvite(o)).toBe(true);
    expect(svc.invites.canInvite(asUser(member))).toBe(false);
    expect(svc.invites.canInvite(asUser(admin))).toBe(true);
    expect(svc.invites.canInvite(null)).toBe(true);
    expect(svc.invites.canInvite(asUser(mkUser('Wiktor', 'viewer')))).toBe(false);

    runAsUser(o, () => {
      expect(() => svc.invites.create({ role: 'admin', projectIds: [secret.id] })).toThrow(ForbiddenError);
      expect(() => svc.invites.create({ projectIds: [] })).toThrow(ForbiddenError);
      // `public` is open (visible) but Olga does not own it.
      expect(() => svc.invites.create({ projectIds: [secret.id, open.id] })).toThrow(ForbiddenError);
      expect(() => svc.invites.create({ projectIds: ['nope'] })).toThrow(NotFoundError);
      expect(svc.invites.create({ role: 'viewer', projectIds: [secret.id] }).invite.status).toBe('pending');
    });
    runAsUser(asUser(member), () => {
      expect(() => svc.invites.create({ projectIds: [open.id] })).toThrow(ForbiddenError);
      expect(() => svc.invites.list()).toThrow(ForbiddenError);
    });
    // A member cannot even see the restricted project: 404 like an unknown id.
    svc.access.addMember(open.id, member.id, 'owner');
    runAsUser(asUser(member), () => {
      expect(() => svc.invites.create({ projectIds: [secret.id] })).toThrow(NotFoundError);
    });
  });

  it('list: admin sees all, an owner only their own; resend / revoke of others answers 404', () => {
    const { owner, admin, member, secret, open } = setup();
    svc.access.addMember(open.id, member.id, 'owner');
    const mine = runAsUser(asUser(owner), () => svc.invites.create({ projectIds: [secret.id] }));
    t += 1;
    const theirs = runAsUser(asUser(member), () => svc.invites.create({ projectIds: [open.id] }));
    t += 1;
    const byAdmin = runAsUser(asUser(admin), () => svc.invites.create({}));
    expect(runAsUser(asUser(admin), () => svc.invites.list()).map((i) => i.id)).toEqual([
      byAdmin.invite.id,
      theirs.invite.id,
      mine.invite.id,
    ]);
    expect(runAsUser(asUser(owner), () => svc.invites.list()).map((i) => i.id)).toEqual([mine.invite.id]);
    expect(runAsUser(asUser(owner), () => svc.invites.list())[0]!.projects).toEqual([
      { id: secret.id, name: 'secret' },
    ]);
    runAsUser(asUser(owner), () => {
      expect(() => svc.invites.revoke(theirs.invite.id)).toThrow(NotFoundError);
      expect(() => svc.invites.resend(byAdmin.invite.id)).toThrow(NotFoundError);
      expect(svc.invites.revoke(mine.invite.id).status).toBe('revoked');
    });
    expect(runAsUser(asUser(admin), () => svc.invites.revoke(theirs.invite.id)).status).toBe('revoked');
  });

  it('a deactivated creator kills the invite; an admin invite needs a creator who is still admin', () => {
    const { owner, admin, secret } = setup();
    const admin2 = mkUser('Bea', 'admin');
    const fromOwner = runAsUser(asUser(owner), () => svc.invites.create({ projectIds: [secret.id] }));
    const adminInvite = runAsUser(asUser(admin2), () => svc.invites.create({ role: 'admin' }));
    svc.users.update(owner.id, { active: false });
    svc.users.update(admin2.id, { role: 'member' });
    expect(svc.invites.preview(fromOwner.token).status).toBe('expired');
    expect(() => svc.invites.accept(fromOwner.token, 'X')).toThrow(new ConflictError(INVITE_CONFLICT.expired));
    expect(() => svc.invites.accept(adminInvite.token, 'Y')).toThrow(new ConflictError(INVITE_CONFLICT.expired));
    // An admin resending it becomes the inviter, so the new link works.
    const again = runAsUser(asUser(admin), () => svc.invites.resend(adminInvite.invite.id));
    expect(again.invite).toMatchObject({ status: 'pending', createdBy: { id: admin.id, name: 'Ada' } });
    expect(svc.invites.accept(again.token, 'Y').user.role).toBe('admin');
  });

  it('a deleted project is skipped on accept and in the listing', () => {
    const { open, secret } = setup();
    const res = svc.invites.create({ projectIds: [open.id, secret.id] });
    sqlite.prepare('DELETE FROM projects WHERE id = ?').run(open.id);
    expect(svc.invites.preview(res.token).projects).toEqual([{ name: 'secret' }]);
    expect(svc.invites.list(null)[0]).toMatchObject({
      projectIds: [open.id, secret.id],
      projects: [{ id: secret.id, name: 'secret' }],
    });
    const { user } = svc.invites.accept(res.token, 'Nowy');
    expect(
      svc.access
        .memberships(null)
        .filter((m) => m.userId === user.id)
        .map((m) => m.projectName),
    ).toEqual(['secret']);
  });

  it('the conditional UPDATE refuses an invite used concurrently (rollback, no second user)', () => {
    const res = svc.invites.create({});
    // Simulate another accept that committed between the read and the update: the status read sees "pending" only
    // because we flip used_at under it via a trigger on the user insert.
    sqlite.exec(
      `CREATE TRIGGER race AFTER INSERT ON users BEGIN UPDATE invites SET used_at = '2026-01-01T00:00:00.000Z'; END`,
    );
    const before = svc.users.list().length;
    expect(() => svc.invites.accept(res.token, 'Racer')).toThrow(new ConflictError(INVITE_CONFLICT.accepted));
    expect(svc.users.list()).toHaveLength(before);
    sqlite.exec('DROP TRIGGER race');
    expect(svc.invites.preview(res.token).status).toBe('pending');
  });
});

describe('invites.deliver (e-mail)', () => {
  const mails = () =>
    sqlite.prepare(`SELECT to_email AS "to", kind, payload FROM mail_deliveries ORDER BY rowid`).all() as Array<{
      to: string;
      kind: string;
      payload: string;
    }>;
  const withMail = (enabled: boolean) => {
    svc = createServices(openDbShared(), new EventBus(), {
      invites: { now: () => t, publicUrl: () => 'https://awm.example.com/' },
      mail: { enabled },
    });
  };
  function openDbShared() {
    sqlite.close();
    const o = openDb(':memory:');
    sqlite = o.sqlite;
    return o.db;
  }

  it('queues the link mail and reports emailed', () => {
    withMail(true);
    const admin = mkUser('Ada <b>', 'admin');
    const p = svc.projects.create({ name: 'Rock & Roll' });
    const issued = runAsUser(asUser(admin), () =>
      svc.invites.create({ role: 'member', projectIds: [p.id], email: 'ola@example.com' }),
    );
    expect(svc.invites.deliver(issued, 'http://ignored')).toEqual({ emailed: true });
    const [row] = mails();
    expect(mails()).toHaveLength(1);
    expect(row).toMatchObject({ to: 'ola@example.com', kind: 'message' });
    const body = JSON.parse(row!.payload) as { subject: string; text: string; html: string };
    expect(body.subject).toBe('Ada <b> invited you to AWM');
    expect(body.text).toContain(`https://awm.example.com/invite/${issued.token}`);
    expect(body.text).toContain('Rock & Roll');
    expect(body.html).toContain('Ada &lt;b&gt;');
    expect(body.html).toContain('Rock &amp; Roll');
    expect(JSON.stringify(inviteActivity())).not.toContain(issued.token);
  });

  it('keeps the invite and returns emailError when queuing fails', () => {
    withMail(true);
    const issued = svc.invites.create({ role: 'member', email: 'not-an-email' });
    const res = svc.invites.deliver(issued);
    expect(res.emailed).toBe(false);
    expect(res.emailError).toMatch(/Invalid email/);
    expect(svc.invites.list()).toHaveLength(1);
    expect(mails()).toHaveLength(0);
  });

  it('is a no-op without SMTP or without an address', () => {
    withMail(false);
    const a = svc.invites.create({ role: 'member', email: 'ola@example.com' });
    expect(svc.invites.deliver(a)).toEqual({ emailed: false });
    withMail(true);
    const b = svc.invites.create({ role: 'member' });
    expect(svc.invites.deliver(b)).toEqual({ emailed: false });
    expect(mails()).toHaveLength(0);
  });

  it('falls back to the request origin without a public URL', () => {
    svc = createServices(openDbShared(), new EventBus(), { mail: { enabled: true } });
    const issued = svc.invites.create({ role: 'member', email: 'ola@example.com' });
    svc.invites.deliver(issued, 'http://board.local:4000');
    expect(JSON.parse(mails()[0]!.payload).text).toContain(`http://board.local:4000/invite/${issued.token}`);
  });
});
