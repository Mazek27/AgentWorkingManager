import type { ServerEvent, User } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { canManage, canSee, isVisible } from './access.js';
import { createServices, type RequestUser, runAsUser, type Services } from './index.js';

let svc: Services;
let sqlite: ReturnType<typeof openDb>['sqlite'];
let events: ServerEvent[];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => sqlite.close());

const asUser = (u: User): RequestUser => ({ id: u.id, name: u.name, role: u.role });
const mkUser = (name: string, role: User['role'] = 'member') => svc.users.create({ name, role }).user;

/** A restricted project owned by `owner`, plus a member and an outsider. */
function restrictedSetup() {
  const owner = mkUser('Olga');
  const member = mkUser('Marek');
  const outsider = mkUser('Zofia');
  const admin = mkUser('Ada', 'admin');
  const viewer = mkUser('Wiktor', 'viewer');
  const project = runAsUser(asUser(owner), () => svc.projects.create({ name: 'secret' }));
  svc.access.addMember(project.id, member.id, 'member');
  svc.access.setVisibility(project.id, 'restricted');
  const open = svc.projects.create({ name: 'public' });
  return { owner, member, outsider, admin, viewer, project, open };
}

describe('access rules (pure)', () => {
  const user = (role: User['role'], projectScope?: string[]): RequestUser => ({
    id: 'u',
    name: 'U',
    role,
    projectScope,
  });
  const open = { id: 'p1', visibility: 'open' as const };
  const restricted = { id: 'p2', visibility: 'restricted' as const };

  it('canSee: anonymous and admin see all, members need a row on restricted projects', () => {
    expect(canSee(null, restricted, null)).toBe(true);
    expect(canSee(user('admin'), restricted, null)).toBe(true);
    expect(canSee(user('member'), open, null)).toBe(true);
    expect(canSee(user('viewer'), open, null)).toBe(true);
    expect(canSee(user('member'), restricted, null)).toBe(false);
    expect(canSee(user('member'), restricted, 'member')).toBe(true);
    expect(canSee(user('viewer'), restricted, 'member')).toBe(true);
  });

  it('canSee: a project scope limits even admins', () => {
    expect(canSee(user('admin', ['p1']), restricted, null)).toBe(false);
    expect(canSee(user('member', ['p2']), open, null)).toBe(false);
    expect(canSee(user('member', ['p1']), open, null)).toBe(true);
  });

  it('canManage: anonymous, admin or owner', () => {
    expect(canManage(null, restricted, null)).toBe(true);
    expect(canManage(user('admin'), open, null)).toBe(true);
    expect(canManage(user('member'), open, 'owner')).toBe(true);
    expect(canManage(user('member'), open, 'member')).toBe(false);
    expect(canManage(user('member'), open, null)).toBe(false);
    expect(canManage(user('member'), restricted, null)).toBe(false);
  });

  it('isVisible', () => {
    expect(isVisible('*', 'x')).toBe(true);
    expect(isVisible(new Set(['a']), 'a')).toBe(true);
    expect(isVisible(new Set(['a']), 'b')).toBe(false);
  });
});

describe('access service', () => {
  it('the named creator becomes owner; anonymous creation adds no member', () => {
    const olga = mkUser('Olga');
    const p = runAsUser(asUser(olga), () => svc.projects.create({ name: 'mine' }));
    expect(svc.access.get(p.id).members).toMatchObject([
      { userId: olga.id, userName: 'Olga', role: 'owner', active: true },
    ]);
    const anon = svc.projects.create({ name: 'anon' });
    expect(svc.access.get(anon.id).members).toEqual([]);
    expect(anon.visibility).toBe('open');
    // A viewer creator is only a member; an unknown user id (no row) adds nothing.
    const wiktor = mkUser('Wiktor', 'viewer');
    const v = runAsUser(asUser(wiktor), () => svc.projects.create({ name: 'viewer-made' }));
    expect(svc.access.get(v.id).members[0]?.role).toBe('member');
    const ghost = runAsUser({ id: 'ghost', name: 'Ghost', role: 'member' }, () =>
      svc.projects.create({ name: 'ghost' }),
    );
    expect(svc.access.get(ghost.id).members).toEqual([]);
  });

  it('projects.list memberCount counts only members whose user is active', () => {
    const a = mkUser('Ann');
    const b = mkUser('Ben');
    const p = svc.projects.create({ name: 'counted' });
    const empty = svc.projects.create({ name: 'empty' });
    svc.access.addMember(p.id, a.id, 'owner');
    svc.access.addMember(p.id, b.id, 'member');
    const count = (id: string) => svc.projects.list().find((x) => x.id === id)?.memberCount;
    expect(count(p.id)).toBe(2);
    expect(count(empty.id)).toBe(0);
    svc.users.update(b.id, { active: false });
    expect(count(p.id)).toBe(1);
  });

  it('visibility matrix across principals', () => {
    const { owner, member, outsider, admin, viewer, project, open } = restrictedSetup();
    const sees = (u: User | null) =>
      runAsUser(u ? asUser(u) : null, () => [svc.access.canSeeProject(project.id), svc.access.canSeeProject(open.id)]);
    expect(sees(null)).toEqual([true, true]);
    expect(sees(admin)).toEqual([true, true]);
    expect(sees(owner)).toEqual([true, true]);
    expect(sees(member)).toEqual([true, true]);
    expect(sees(outsider)).toEqual([false, true]);
    expect(sees(viewer)).toEqual([false, true]);
    expect(svc.access.visibleProjectIds(null)).toBe('*');
    expect(svc.access.visibleProjectIds(asUser(admin))).toBe('*');
    expect([...(svc.access.visibleProjectIds(asUser(outsider)) as Set<string>)]).toEqual([open.id]);
    expect((svc.access.visibleProjectIds(asUser(member)) as Set<string>).has(project.id)).toBe(true);
    // Scope intersection.
    const scoped = { ...asUser(member), projectScope: [project.id] };
    expect([...(svc.access.visibleProjectIds(scoped) as Set<string>)]).toEqual([project.id]);
    const scopedAdmin = { ...asUser(admin), projectScope: [open.id] };
    expect([...(svc.access.visibleProjectIds(scopedAdmin) as Set<string>)]).toEqual([open.id]);
    // filterVisible on project rows (id) and on rows with projectId.
    const rows = [{ id: project.id }, { id: open.id }];
    expect(runAsUser(asUser(outsider), () => svc.access.filterVisible(rows))).toEqual([{ id: open.id }]);
    expect(svc.access.filterVisible([{ projectId: project.id }], undefined, asUser(outsider))).toEqual([]);
    // userCanSee (push / watchers): null = anonymous, deactivated or unknown users see nothing.
    expect(svc.access.userCanSee(null, project.id)).toBe(true);
    expect(svc.access.userCanSee(member.id, project.id)).toBe(true);
    expect(svc.access.userCanSee(outsider.id, project.id)).toBe(false);
    expect(svc.access.userCanSee('nope', open.id)).toBe(false);
    svc.users.update(member.id, { active: false });
    expect(svc.access.userCanSee(member.id, project.id)).toBe(false);
  });

  it('assertProject / assertResource hide restricted resources as unknown ids', () => {
    const { outsider, project } = restrictedSetup();
    const task = svc.tasks.create({ projectId: project.id, title: 'hidden', subtasks: ['s1'] });
    const subtaskId = svc.tasks.get(task.id)!.subtasks[0].id;
    runAsUser(asUser(outsider), () => {
      expect(() => svc.access.assertProject(project.id)).toThrow(`Project not found: ${project.id}`);
      expect(() => svc.access.assertResource('task', task.id)).toThrow(`Task not found: ${task.id}`);
      expect(() => svc.access.assertResource('subtask', subtaskId)).toThrow(`Subtask not found: ${subtaskId}`);
      // Unknown ids pass: the handler answers them itself.
      expect(() => svc.access.assertResource('task', 'unknown')).not.toThrow();
      expect(() => svc.access.assertProject('unknown')).toThrow(NotFoundError);
    });
    expect(svc.access.projectOf('subtask', subtaskId)).toBe(project.id);
    // A task key (`KEY-N`, any case) resolves like the id.
    const key = `${svc.projects.get(project.id)!.key}-${svc.tasks.get(task.id)!.number}`;
    expect(svc.access.projectOf('task', key.toLowerCase())).toBe(project.id);
    runAsUser(asUser(outsider), () =>
      expect(() => svc.access.assertResource('task', key)).toThrow(`Task not found: ${key}`),
    );
    expect(svc.access.projectOf('project', project.id)).toBe(project.id);
    expect(svc.access.projectOf('label', 'x')).toBeNull();
  });

  it('manage access: owner and admin may, members get 403, outsiders 404', () => {
    const { member, outsider, admin, project, owner } = restrictedSetup();
    runAsUser(asUser(member), () => {
      expect(svc.access.get(project.id)).toMatchObject({
        myRole: 'member',
        canManage: false,
        visibility: 'restricted',
      });
      expect(() => svc.access.setVisibility(project.id, 'open')).toThrow(ForbiddenError);
      expect(() => svc.access.setMember(project.id, outsider.id, 'member')).toThrow(ForbiddenError);
      expect(() => svc.access.removeMember(project.id, owner.id)).toThrow(ForbiddenError);
    });
    runAsUser(asUser(outsider), () => {
      expect(() => svc.access.get(project.id)).toThrow(NotFoundError);
      expect(() => svc.access.setMember(project.id, outsider.id, 'member')).toThrow(NotFoundError);
    });
    runAsUser(asUser(admin), () => {
      expect(svc.access.get(project.id)).toMatchObject({ myRole: null, canManage: true });
      expect(svc.access.setMember(project.id, outsider.id, 'member').members.map((m) => m.userName)).toEqual([
        'Olga',
        'Marek',
        'Zofia',
      ]);
    });
    runAsUser(asUser(owner), () => {
      expect(svc.access.get(project.id)).toMatchObject({ myRole: 'owner', canManage: true });
      expect(svc.access.setMember(project.id, outsider.id, 'owner').members.map((m) => [m.userName, m.role])).toEqual([
        ['Olga', 'owner'],
        ['Zofia', 'owner'],
        ['Marek', 'member'],
      ]);
    });
  });

  it('invariants: restricted needs an active owner; last owner cannot leave; viewers cannot own', () => {
    const p = svc.projects.create({ name: 'p' });
    expect(() => svc.access.setVisibility(p.id, 'restricted')).toThrow(ConflictError);
    const viewer = mkUser('Wiktor', 'viewer');
    expect(() => svc.access.setMember(p.id, viewer.id, 'owner')).toThrow(InvalidInputError);
    svc.access.setMember(p.id, viewer.id, 'member');
    // A viewer member is not an owner: still no owner.
    expect(() => svc.access.setVisibility(p.id, 'restricted')).toThrow(ConflictError);
    const olga = mkUser('Olga');
    svc.access.setMember(p.id, olga.id, 'owner');
    svc.access.setVisibility(p.id, 'restricted');
    expect(() => svc.access.setMember(p.id, olga.id, 'member')).toThrow(ConflictError);
    expect(() => svc.access.removeMember(p.id, olga.id)).toThrow(ConflictError);
    // A second owner makes it possible.
    const ada = mkUser('Ada');
    svc.access.setMember(p.id, ada.id, 'owner');
    svc.access.setMember(p.id, olga.id, 'member');
    expect(svc.access.removeMember(p.id, olga.id).members.map((m) => m.userName)).toEqual(['Ada', 'Wiktor']);
    // Open projects may lose every owner.
    svc.access.setVisibility(p.id, 'open');
    svc.access.removeMember(p.id, ada.id);
    // Deactivated users and unknown users / members.
    const gone = mkUser('Gone');
    svc.users.update(gone.id, { active: false });
    expect(() => svc.access.setMember(p.id, gone.id, 'member')).toThrow(InvalidInputError);
    expect(() => svc.access.setMember(p.id, 'nobody', 'member')).toThrow('User not found: nobody');
    expect(() => svc.access.removeMember(p.id, olga.id)).toThrow('Project member not found');
  });

  it('records activity and emits project.changed once per write; no-ops write nothing', () => {
    const p = svc.projects.create({ name: 'p' });
    const olga = mkUser('Olga');
    events.length = 0;
    svc.access.setMember(p.id, olga.id, 'member');
    svc.access.setMember(p.id, olga.id, 'owner');
    svc.access.setMember(p.id, olga.id, 'owner');
    svc.access.setVisibility(p.id, 'restricted');
    svc.access.setVisibility(p.id, 'restricted');
    svc.access.setVisibility(p.id, 'open');
    svc.access.removeMember(p.id, olga.id);
    expect(events.filter((e) => e.type === 'project.changed')).toHaveLength(5);
    const rows = sqlite
      .prepare(`SELECT type, payload FROM activity WHERE project_id = ? AND type LIKE 'project.%' ORDER BY rowid`)
      .all(p.id) as { type: string; payload: string }[];
    expect(rows.map((r) => [r.type, JSON.parse(r.payload)])).toEqual([
      ['project.created', { name: 'p' }],
      ['project.member_added', { userId: olga.id, userName: 'Olga', role: 'member' }],
      ['project.member_role_changed', { userId: olga.id, userName: 'Olga', from: 'member', to: 'owner' }],
      ['project.visibility_changed', { from: 'open', to: 'restricted' }],
      ['project.visibility_changed', { from: 'restricted', to: 'open' }],
      ['project.member_removed', { userId: olga.id, userName: 'Olga', role: 'owner' }],
    ]);
  });

  it('getOrCreateByName: a hidden project answers Forbidden; visible ones are returned', () => {
    const { outsider, member, project } = restrictedSetup();
    runAsUser(asUser(outsider), () => {
      expect(() => svc.projects.getOrCreateByName('secret')).toThrow(ForbiddenError);
      expect(() => svc.projects.getOrCreateByName('SECRET')).toThrow('No access to project "SECRET"');
    });
    expect(runAsUser(asUser(member), () => svc.projects.getOrCreateByName('secret')).id).toBe(project.id);
    expect(svc.projects.getOrCreateByName('secret').id).toBe(project.id);
  });

  it('memberships: limited to projects the principal sees', () => {
    const { owner, member, outsider, project } = restrictedSetup();
    const open = runAsUser(asUser(owner), () => svc.projects.create({ name: 'aaa-open' }));
    expect(svc.access.memberships(null).map((m) => [m.projectName, m.userId])).toEqual([
      ['aaa-open', owner.id],
      ['secret', owner.id],
      ['secret', member.id],
    ]);
    expect(svc.access.memberships(asUser(outsider))).toEqual([
      { userId: owner.id, projectId: open.id, projectName: 'aaa-open', role: 'owner' },
    ]);
    expect(runAsUser(asUser(member), () => svc.access.memberships()).some((m) => m.projectId === project.id)).toBe(
      true,
    );
  });
});
