import {
  ACTIVITY_HINT_TEXT_MAX,
  AWM_PROTOCOL_VERSION,
  NOTE_VERSIONS_PER_TARGET,
  OverviewSchema,
  PROJECT_NOTES_MAX,
  PROJECT_NOTES_SHORT_MAX,
  READ_MESSAGES_CURSOR_MAX,
  type ServerEvent,
  ServerEventSchema,
  shortenProjectNotes,
  TaskPageQuerySchema,
  UpdateSubtaskInput,
  UpdateTaskInput,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { listItem } from '../mcp/results.js';
import { createActivityService } from './activity.js';
import { inboxBacklogMinutes } from './agents.js';
import { createContext } from './context.js';
import { createServices, type Services } from './index.js';
import { computeMilestoneForecast } from './milestone-forecast.js';
import { DEFAULT_DEFINITION_OF_DONE } from './projects.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let bus: EventBus;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const register = (name = 'alice', project = 'demo') => svc.agents.register({ name, project });

describe('projects', () => {
  it('creates, rejects duplicate names (case-insensitive) and records activity', () => {
    const p = svc.projects.create({ name: 'Demo', rootPath: '/src/demo' });
    expect(p).toMatchObject({ name: 'Demo', rootPath: '/src/demo', description: null });
    expect(() => svc.projects.create({ name: 'demo' })).toThrow(ConflictError);
    expect(svc.activity.listForProject(p.id, 10).map((a) => a.type)).toEqual(['project.created']);
    expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
  });

  it('list() includes taskCounts per status', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.create({ name: 'empty' });
    svc.tasks.create({ projectId: p.id, title: 'a' });
    svc.tasks.create({ projectId: p.id, title: 'b', status: 'done' });
    svc.tasks.create({ projectId: p.id, title: 'c', status: 'done' });
    const list = svc.projects.list();
    expect(list.find((x) => x.id === p.id)?.taskCounts).toEqual({
      total: 3,
      todo: 1,
      in_progress: 0,
      in_review: 0,
      done: 2,
      blocked: 0,
    });
    expect(list.find((x) => x.name === 'empty')?.taskCounts.total).toBe(0);
  });

  it('getOrCreateByName returns the existing project', () => {
    const a = svc.projects.getOrCreateByName('demo', '/x');
    const b = svc.projects.getOrCreateByName('demo');
    expect(b.id).toBe(a.id);
    expect(svc.projects.list()).toHaveLength(1);
  });

  it('update throws NotFoundError for unknown id', () => {
    expect(() => svc.projects.update('nope', { name: 'x' })).toThrow(NotFoundError);
  });
});

describe('agents', () => {
  it('register creates project + agent and returns claimable tasks', () => {
    const { agent, project, claimableTasks, otherOpenCount } = register();
    expect(project.name).toBe('demo');
    expect(agent).toMatchObject({ name: 'alice', projectId: project.id, sessionLabel: null });
    expect(claimableTasks).toEqual([]);
    expect(otherOpenCount).toBe(0);
    const types = svc.activity.listForProject(project.id, 10).map((a) => a.type);
    expect(types).toEqual(expect.arrayContaining(['project.created', 'agent.registered']));
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
  });

  it('register stores the optional role, keeps it when omitted and replaces it when given (CONTRACT "Agent roles")', () => {
    const first = svc.agents.register({ name: 'alice', project: 'demo', role: 'implementer' });
    expect(first.agent.role).toBe('implementer');
    expect(svc.activity.listForProject(first.project.id, 1)[0]?.payload).toMatchObject({ role: 'implementer' });
    expect(register().agent.role).toBe('implementer');
    const changed = svc.agents.register({ name: 'alice', project: 'demo', role: 'reviewer' });
    expect(changed.agent.id).toBe(first.agent.id);
    expect(svc.agents.get(first.agent.id)?.role).toBe('reviewer');
    expect(register('bob').agent.role).toBeNull();
    expect(svc.agents.list(first.project.id).map((a) => [a.name, a.role])).toEqual(
      expect.arrayContaining([
        ['alice', 'reviewer'],
        ['bob', null],
      ]),
    );
    expect(svc.agents.register({ name: 'alice', project: 'demo', role: null }).agent.role).toBeNull();
    expect(svc.agents.get(first.agent.id)?.role).toBeNull();
  });

  it('updateDescription sets and clears the text with agent.description_changed, and the same text is a no-op', () => {
    const { agent, project } = register();
    events.length = 0;
    const text = 'Moves the map to a canvas.';
    expect(svc.agents.updateDescription(agent.id, text, agent.id).description).toBe(text);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.description_changed',
      agentId: agent.id,
      payload: { agentId: agent.id, name: 'alice', to: text },
    });
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });

    events.length = 0;
    expect(svc.agents.updateDescription(agent.id, text, agent.id).description).toBe(text);
    expect(events).toEqual([]);
    expect(svc.agents.updateDescription(agent.id, null, agent.id).description).toBeNull();
  });

  it('updateRole sets and clears the role with agent.role_changed + agent.changed; same role is a no-op', () => {
    const { agent, project } = register();
    const actor = register('orchestrator').agent;
    events.length = 0;
    expect(svc.agents.updateRole(agent.id, 'planner').role).toBe('planner');
    const row = svc.activity.listForProject(project.id, 1)[0];
    expect(row).toMatchObject({
      type: 'agent.role_changed',
      agentId: null,
      payload: { agentId: agent.id, name: 'alice', from: null, to: 'planner' },
    });
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });

    events.length = 0;
    expect(svc.agents.updateRole(agent.id, 'planner').role).toBe('planner');
    expect(events).toEqual([]);
    expect(svc.activity.listForProject(project.id, 1)[0]?.id).toBe(row?.id);

    expect(svc.agents.updateRole(agent.id, null, actor.id).role).toBeNull();
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.role_changed',
      agentId: actor.id,
      payload: { from: 'planner', to: null },
    });
    expect(svc.agents.get(agent.id)?.role).toBeNull();
    expect(() => svc.agents.updateRole('nope', 'other')).toThrow(NotFoundError);
  });

  it('setPaused pauses and resumes (human only), emits agent.changed + task.changed, no-op on the same state', () => {
    const { agent, project } = register();
    const task = svc.tasks.create({ projectId: project.id, title: 'T', agentId: agent.id });
    events.length = 0;
    const paused = svc.agents.setPaused(agent.id, true, '  hold on ', undefined);
    expect(paused).toMatchObject({ pausedAt: expect.any(String), pauseReason: 'hold on', pausedBy: null });
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo' });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.paused',
      agentId: null,
      payload: { agentId: agent.id, name: 'alice', reason: 'hold on' },
    });

    events.length = 0;
    expect(svc.agents.setPaused(agent.id, true, 'other', undefined).pauseReason).toBe('hold on');
    expect(events).toEqual([]);

    expect(() => svc.agents.setPaused(agent.id, false, null, { agentId: agent.id })).toThrow(ConflictError);
    expect(() => svc.agents.setPaused(agent.id, false, null, { via: 'mcp' })).toThrow(ConflictError);
    expect(() => svc.agents.assertAgentActive(agent.id)).toThrow(/is paused: hold on/);
    const other = svc.tasks.create({ projectId: project.id, title: 'U' });
    expect(() => svc.tasks.claim(other.id, agent.id)).toThrow(ConflictError);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'V', agentId: agent.id })).toThrow(ConflictError);
    expect(svc.tasks.release(task.id, agent.id).status).toBe('todo');

    const resumed = svc.agents.setPaused(agent.id, false, null, undefined);
    expect(resumed).toMatchObject({ pausedAt: null, pauseReason: null, pausedBy: null });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.unpaused',
      payload: { agentId: agent.id, pausedSince: paused.pausedAt },
    });
    expect(svc.tasks.claim(other.id, agent.id).assignedAgentId).toBe(agent.id);
    expect(() => svc.agents.setPaused('nope', true, null, undefined)).toThrow(NotFoundError);
  });

  it('requestStop / cancelStop / ackStop; the request survives re-register; register reports the flags', () => {
    const { agent, project } = register();
    const first = svc.agents.requestStop(agent.id, 'wrap up', undefined);
    expect(first).toMatchObject({ stopRequestedAt: expect.any(String), stopReason: 'wrap up' });
    expect(svc.agents.requestStop(agent.id, 'again', undefined)).toMatchObject({
      stopRequestedAt: first.stopRequestedAt,
      stopReason: 'wrap up',
    });
    expect(() => svc.agents.requestStop(agent.id, null, { agentId: agent.id })).toThrow(ConflictError);
    expect(() => svc.agents.assertAgentActive(agent.id)).toThrow(/has a stop request: wrap up/);
    expect(register().agent.stopRequestedAt).toBe(first.stopRequestedAt);

    events.length = 0;
    expect(svc.agents.ackStop(agent.id, ['t1']).stopRequestedAt).toBeNull();
    expect(events).toContainEqual({ type: 'agent.changed', projectId: project.id });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.stop_acknowledged',
      agentId: agent.id,
      payload: { agentId: agent.id, releasedTaskIds: ['t1'] },
    });
    events.length = 0;
    svc.agents.ackStop(agent.id, []);
    expect(events).toEqual([]);

    svc.agents.requestStop(agent.id, undefined, undefined);
    expect(svc.agents.cancelStop(agent.id, undefined).stopRequestedAt).toBeNull();
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'agent.stop_cancelled' });
    expect(() => svc.agents.cancelStop(agent.id, { via: 'mcp' })).toThrow(ConflictError);
    expect(svc.agents.controlOf(svc.agents.mustGet(agent.id))).toEqual({
      paused: false,
      pauseReason: null,
      pausedBy: null,
      pausedAt: null,
      stopRequested: false,
      stopReason: null,
      stopRequestedAt: null,
    });
  });

  it('task lists filter by the role of the assigned agent', () => {
    const impl = svc.agents.register({ name: 'impl', project: 'demo', role: 'implementer' });
    const rev = svc.agents.register({ name: 'rev', project: 'demo', role: 'reviewer' });
    const none = svc.agents.register({ name: 'plain', project: 'demo' });
    const projectId = impl.project.id;
    svc.tasks.create({ projectId, title: 'by impl', agentId: impl.agent.id });
    svc.tasks.create({ projectId, title: 'by rev', agentId: rev.agent.id });
    svc.tasks.create({ projectId, title: 'by plain', agentId: none.agent.id });
    svc.tasks.create({ projectId, title: 'unassigned' });
    const titles = (role?: 'implementer' | 'reviewer' | 'planner') =>
      svc.tasks
        .list(projectId, { role })
        .map((t) => t.title)
        .sort();
    expect(titles('implementer')).toEqual(['by impl']);
    expect(titles('reviewer')).toEqual(['by rev']);
    expect(titles('planner')).toEqual([]);
    expect(titles()).toHaveLength(4);
    const page = svc.tasks.page(projectId, TaskPageQuerySchema.parse({ role: 'reviewer' }));
    expect(page.items.map((t) => t.title)).toEqual(['by rev']);
    expect(page.items[0]?.assignedAgent?.role).toBe('reviewer');
  });

  it('register reuses an agent with the same name+project and bumps lastSeenAt', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const first = register();
    svc.tasks.create({ projectId: first.project.id, title: 'open' });
    svc.tasks.create({ projectId: first.project.id, title: 'closed', status: 'done' });
    vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
    const second = register();
    expect(second.agent.id).toBe(first.agent.id);
    expect(second.agent.lastSeenAt).toBe('2026-01-01T01:00:00.000Z');
    expect(second.agent.registeredAt).toBe('2026-01-01T00:00:00.000Z');
    expect(second.claimableTasks.map((t) => t.title)).toEqual(['open']);
    expect(svc.agents.list(first.project.id)).toHaveLength(1);
  });

  it('register repairs a broken stored rootPath with an absolute one and keeps a valid one', () => {
    const p = svc.projects.create({ name: 'demo', rootPath: 'C:UsersmerepoX' });
    events.length = 0;
    const r = svc.agents.register({ name: 'alice', project: 'demo', rootPath: 'C:\\Users\\me\\repo' });
    expect(r.project.rootPath).toBe('C:\\Users\\me\\repo');
    expect(svc.projects.get(p.id)!.rootPath).toBe('C:\\Users\\me\\repo');
    expect(svc.activity.listForProject(p.id, 10).find((a) => a.type === 'project.updated')).toMatchObject({
      payload: { changed: ['rootPath'] },
    });
    expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });

    // A valid stored rootPath is never overwritten, not even by another absolute one.
    svc.agents.register({ name: 'bob', project: 'demo', rootPath: 'D:\\elsewhere' });
    expect(svc.projects.get(p.id)!.rootPath).toBe('C:\\Users\\me\\repo');

    // A relative stored rootPath is repaired by a POSIX absolute one; a broken incoming one changes nothing.
    const q = svc.projects.create({ name: 'posix', rootPath: 'home/me/repo' });
    svc.agents.register({ name: 'alice', project: 'posix', rootPath: 'C:Usersme' });
    expect(svc.projects.get(q.id)!.rootPath).toBe('home/me/repo');
    svc.agents.register({ name: 'alice', project: 'posix', rootPath: '/home/me/repo' });
    expect(svc.projects.get(q.id)!.rootPath).toBe('/home/me/repo');
  });

  it('register adds a checkout outside every known root to rootPaths (other OS sharing the DB)', () => {
    const p = svc.projects.create({ name: 'dual', rootPath: 'C:\\Users\\me\\repo' });
    expect(p.rootPaths).toEqual([]);
    const r = svc.agents.register({ name: 'alice', project: 'dual', rootPath: '/home/me/repo' });
    expect(r.project).toMatchObject({ rootPath: 'C:\\Users\\me\\repo', rootPaths: ['/home/me/repo'] });
    expect(svc.activity.listForProject(p.id, 10).find((a) => a.type === 'project.updated')).toMatchObject({
      payload: { changed: ['rootPaths'] },
    });

    // A known root (any spelling), a path inside one (a worktree) or a broken path adds nothing.
    for (const rootPath of ['c:/users/me/repo/', '/home/me/repo/', '/home/me/repo/.claude/worktrees/x', 'C:Usersme']) {
      svc.agents.register({ name: 'bob', project: 'dual', rootPath });
    }
    expect(svc.projects.get(p.id)!.rootPaths).toEqual(['/home/me/repo']);
  });

  describe('project identity by repoUrl (register)', () => {
    const SSH = 'git@github.com:Mazek27/AgentWorkingManager.git';
    const HTTPS = 'https://github.com/Mazek27/AgentWorkingManager';
    const updates = (projectId: string) =>
      svc.activity.listForProject(projectId, 50).filter((a) => a.type === 'project.updated');

    it('a different folder name with the same origin resolves to the same project and appends the new rootPath', () => {
      const p = svc.projects.create({
        name: 'AgentWorkingManager',
        rootPath: '/home/me/AgentWorkingManager',
        repoUrl: HTTPS,
      });
      events.length = 0;
      const r = svc.agents.register({ name: 'alice', project: 'awm-copy', rootPath: '/srv/awm-copy', repoUrl: SSH });
      expect(r.project.id).toBe(p.id);
      expect(r.project).toMatchObject({ name: 'AgentWorkingManager', repoUrl: HTTPS, rootPaths: ['/srv/awm-copy'] });
      expect(svc.projects.list()).toHaveLength(1);
      expect(updates(p.id)[0]).toMatchObject({ payload: { changed: ['rootPaths'] } });
      expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
    });

    it('ssh, ssh:// and https forms of one remote match, case-insensitively, and win over a name match', () => {
      const p = svc.projects.create({ name: 'repo', repoUrl: 'http://GitHub.com/me/Repo.git/' });
      const other = svc.projects.create({ name: 'by-name' });
      for (const repoUrl of [
        'git@github.com:me/repo.git',
        'ssh://git@github.com:22/me/REPO',
        'https://www.github.com/me/repo/',
      ]) {
        expect(svc.projects.resolveProject({ name: 'by-name', repoUrl }).id).toBe(p.id);
      }
      expect(svc.projects.get(other.id)!.repoUrl).toBeNull();
    });

    it('without repoUrl, or with an unparseable one, resolves by name as before', () => {
      const p = svc.projects.create({ name: 'plain', rootPath: '/a', repoUrl: HTTPS });
      expect(svc.agents.register({ name: 'alice', project: 'plain', rootPath: '/a' }).project.id).toBe(p.id);
      const q = svc.projects.create({ name: 'local' });
      for (const repoUrl of ['', '/srv/repo.git', 'file:///srv/repo', 'not a url']) {
        expect(svc.projects.resolveProject({ name: 'local', repoUrl }).id).toBe(q.id);
      }
      expect(svc.projects.get(q.id)!.repoUrl).toBeNull();
      expect(updates(q.id)).toEqual([]);
      // A new project from an unparseable remote gets no repoUrl.
      expect(svc.projects.resolveProject({ name: 'fresh', repoUrl: 'C:\\repo' }).repoUrl).toBeNull();
    });

    it('a name match without repoUrl gets the canonical one stored, in one update with the rootPaths change', () => {
      const p = svc.projects.create({ name: 'named', rootPath: '/home/me/named' });
      events.length = 0;
      const r = svc.agents.register({ name: 'alice', project: 'named', rootPath: 'D:\\named', repoUrl: SSH });
      expect(r.project).toMatchObject({ id: p.id, repoUrl: HTTPS, rootPaths: ['D:\\named'] });
      expect(updates(p.id)).toHaveLength(1);
      expect(updates(p.id)[0]!.payload).toEqual({ changed: ['rootPaths', 'repoUrl'] });
      expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
      // Now found by repository from any folder name.
      expect(svc.projects.resolveProject({ name: 'elsewhere', repoUrl: HTTPS }).id).toBe(p.id);
    });

    it('a name match with a different repoUrl keeps it and still resolves by name', () => {
      const p = svc.projects.create({ name: 'mine', repoUrl: 'https://gitlab.com/me/mine' });
      expect(svc.projects.resolveProject({ name: 'mine', repoUrl: SSH }).id).toBe(p.id);
      expect(svc.projects.get(p.id)!.repoUrl).toBe('https://gitlab.com/me/mine');
      expect(updates(p.id)).toEqual([]);
    });

    it('no match creates the project with the canonical repoUrl and rootPath', () => {
      const r = svc.agents.register({ name: 'alice', project: 'newproj', rootPath: '/x/newproj', repoUrl: SSH });
      expect(r.project).toMatchObject({ name: 'newproj', rootPath: '/x/newproj', repoUrl: HTTPS });
      expect(svc.projects.list()).toHaveLength(1);
    });

    it('create and update reject a repository already linked to another project (409); own value and null pass', () => {
      const a = svc.projects.create({ name: 'a', repoUrl: HTTPS });
      expect(() =>
        svc.projects.create({ name: 'b', repoUrl: 'https://github.com/mazek27/agentworkingmanager.git' }),
      ).toThrow(`Repository already linked to project "a": https://github.com/mazek27/agentworkingmanager`);
      const b = svc.projects.create({ name: 'b' });
      expect(() => svc.projects.update(b.id, { repoUrl: `${HTTPS}/` })).toThrow(ConflictError);
      expect(svc.projects.get(b.id)!.repoUrl).toBeNull();
      expect(svc.projects.update(a.id, { repoUrl: 'https://github.com/MAZEK27/AgentWorkingManager' }).repoUrl).toBe(
        'https://github.com/MAZEK27/AgentWorkingManager',
      );
      expect(svc.projects.update(a.id, { repoUrl: null }).repoUrl).toBeNull();
      expect(svc.projects.update(b.id, { repoUrl: HTTPS }).repoUrl).toBe(HTTPS);
    });

    it('a hidden project matched by repoUrl answers Forbidden like a name match', () => {
      svc.projects.create({ name: 'a', repoUrl: HTTPS });
      vi.spyOn(svc.access, 'canSeeProject').mockReturnValue(false);
      expect(() => svc.projects.resolveProject({ name: 'other', repoUrl: SSH })).toThrow('No access to project "a"');
    });
  });

  it('update replaces rootPaths, dropping blanks, duplicates and the primary rootPath', () => {
    const p = svc.projects.create({ name: 'roots', rootPath: '/a' });
    const u = svc.projects.update(p.id, { rootPaths: [' D:\\x ', '', '/a/', 'd:/x', '/b'] });
    expect(u.rootPaths).toEqual(['D:\\x', '/b']);
    // Promoting one of the other roots to primary removes it from the list.
    expect(svc.projects.update(p.id, { rootPath: '/b' })).toMatchObject({ rootPath: '/b', rootPaths: ['D:\\x'] });
    expect(svc.projects.update(p.id, { rootPaths: [] }).rootPaths).toEqual([]);
  });

  it('register returns protocolVersion and status current when client matches', () => {
    const r = svc.agents.register({ name: 'alice', project: 'demo', protocolVersion: AWM_PROTOCOL_VERSION });
    expect(r.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
    expect(r.protocolStatus).toBe('current');
    const act = svc.activity.listForProject(r.project.id, 10).find((a) => a.type === 'agent.registered');
    expect(act?.payload).toEqual({ name: 'alice', clientProtocol: AWM_PROTOCOL_VERSION, protocolStatus: 'current' });
  });

  it('register without protocolVersion -> outdated, activity payload {name, clientProtocol:null, protocolStatus:outdated}', () => {
    const r = register();
    expect(r.protocolStatus).toBe('outdated');
    const act = svc.activity.listForProject(r.project.id, 10).find((a) => a.type === 'agent.registered');
    expect(act?.payload).toEqual({ name: 'alice', clientProtocol: null, protocolStatus: 'outdated' });
  });

  it('register with higher protocolVersion -> newer', () => {
    const r = svc.agents.register({ name: 'alice', project: 'demo', protocolVersion: AWM_PROTOCOL_VERSION + 1 });
    expect(r.protocolStatus).toBe('newer');
    expect(r.protocolVersion).toBe(AWM_PROTOCOL_VERSION);
  });

  it('touch throttles agent.changed events to one per 10s', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { agent } = register();
    events.length = 0;
    svc.agents.touch(agent.id);
    vi.setSystemTime(new Date('2026-01-01T00:00:11Z'));
    svc.agents.touch(agent.id);
    svc.agents.touch(agent.id);
    expect(svc.agents.get(agent.id)?.lastSeenAt).toBe('2026-01-01T00:00:11.000Z');
  });
});

describe('tasks', () => {
  it('create with subtasks returns detail with counts, activity and events', () => {
    const { agent, project } = register();
    events.length = 0;
    const t = svc.tasks.create(
      { projectId: project.id, title: 'Build', subtasks: ['one', 'two'], agentId: agent.id },
      { agentId: agent.id },
    );
    expect(t).toMatchObject({ title: 'Build', status: 'todo', assignedAgentId: agent.id, position: 1 });
    expect(t.assignedAgent?.name).toBe('alice');
    expect(t.subtaskCounts).toEqual({ total: 2, todo: 2, in_progress: 0, done: 0, blocked: 0 });
    expect(t.subtasks.map((s) => [s.title, s.position])).toEqual([
      ['one', 1],
      ['two', 2],
    ]);
    const types = t.activity.map((a) => a.type).sort();
    expect(types).toEqual(['subtask.created', 'subtask.created', 'task.created']);
    const created = t.activity.find((a) => a.type === 'task.created');
    expect(created).toMatchObject({
      agentId: agent.id,
      agentName: 'alice',
      payload: { title: 'Build', subtaskCount: 2 },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id, status: 'todo' });
    expect(events).toContainEqual({ type: 'activity.added', projectId: project.id, taskId: t.id });
    // subtask.created rows are written without their own events: one activity.added (task.created) per create.
    expect(events.filter((e) => e.type === 'activity.added')).toEqual([
      { type: 'activity.added', projectId: project.id, taskId: t.id },
    ]);

    const second = svc.tasks.create({ projectId: project.id, title: 'Next' });
    expect(second.position).toBe(2);
    expect(svc.tasks.list(project.id).map((x) => x.title)).toEqual(['Build', 'Next']);
  });

  it('list items carry hasNotes instead of the notes text; the detail keeps the notes', () => {
    const { agent, project } = register();
    const withNotes = svc.tasks.create(
      { projectId: project.id, title: 'Noted', agentId: agent.id },
      { agentId: agent.id },
    );
    svc.tasks.update(withNotes.id, { notes: 'long scratchpad' }, { agentId: agent.id });
    const blank = svc.tasks.create({ projectId: project.id, title: 'Blank' });
    svc.tasks.update(blank.id, { notes: '   ' }, {});
    const bare = svc.tasks.create({ projectId: project.id, title: 'Bare' });

    const list = svc.tasks.list(project.id);
    for (const t of list) expect(t).not.toHaveProperty('notes');
    expect(Object.fromEntries(list.map((t) => [t.title, t.hasNotes]))).toEqual({
      Noted: true,
      Blank: false,
      Bare: false,
    });
    expect(svc.tasks.page(project.id, { limit: 10 }).items.map((t) => 'notes' in t)).toEqual([false, false, false]);
    expect(svc.agents.register({ name: 'alice', project: 'demo' }).claimableTasks.every((t) => !('notes' in t))).toBe(
      true,
    );

    expect(svc.tasks.get(withNotes.id)).toMatchObject({ notes: 'long scratchpad', hasNotes: true });
    expect(svc.tasks.get(bare.id)).toMatchObject({ notes: null, hasNotes: false });

    svc.tasks.delete(withNotes.id, {});
    const [trashed] = svc.tasks.trash(project.id).tasks;
    expect(trashed).toMatchObject({ id: withNotes.id, hasNotes: true });
    expect(trashed).not.toHaveProperty('notes');
  });

  it('list items carry hasHandoff: true once the task has a handoff summary', () => {
    const { agent, project } = register();
    const done = svc.tasks.create({ projectId: project.id, title: 'Done', agentId: agent.id }, { agentId: agent.id });
    svc.tasks.update(
      done.id,
      { status: 'done', summary: { changed: 'x', files: [], remaining: '' } },
      { agentId: agent.id },
    );
    svc.tasks.create({ projectId: project.id, title: 'Open' });

    const list = svc.tasks.list(project.id);
    expect(Object.fromEntries(list.map((t) => [t.title, t.hasHandoff]))).toEqual({ Done: true, Open: false });
    expect(svc.tasks.page(project.id, { limit: 10 }).items.map((t) => t.hasHandoff)).toEqual([true, false]);
    // The detail carries it too (the inbox QuestionDetail's TaskChipsCard reads it from GET /api/tasks/:id).
    expect(svc.tasks.get(done.id)).toMatchObject({ hasHandoff: true });
    expect(svc.tasks.get(list.find((t) => t.title === 'Open')!.id)).toMatchObject({ hasHandoff: false });

    svc.tasks.delete(done.id, {});
    expect(svc.tasks.trash(project.id).tasks[0]).toMatchObject({ id: done.id, hasHandoff: true });
  });

  it('emits events only after the transaction commits', () => {
    const { project } = register();
    const inTx: boolean[] = [];
    bus.subscribe(() => inTx.push(sqlite.inTransaction));
    svc.tasks.create({ projectId: project.id, title: 'x', subtasks: ['a'] });
    expect(inTx.length).toBeGreaterThan(0);
    expect(inTx.every((v) => v === false)).toBe(true);
  });

  it('update records status_changed vs updated and filters list by status', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { status: 'in_progress' });
    const after = svc.tasks.update(t.id, { title: 'T2', description: 'd' });
    const [latest, statusRow] = after.activity;
    expect(latest).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['title', 'description'] },
      agentId: null,
    });
    expect(statusRow).toMatchObject({ type: 'task.status_changed', payload: { from: 'todo', to: 'in_progress' } });
    expect(svc.tasks.list(project.id, { status: ['in_progress'] }).map((x) => x.id)).toEqual([t.id]);
    expect(svc.tasks.list(project.id, { status: ['todo'] })).toEqual([]);
  });

  it('addNote writes note entries (task and subtask) and leaves the notes scratchpad alone', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    svc.tasks.addNote(t.id, { text: 'first' });
    const d = svc.tasks.addNote(t.id, { text: 'second' }, { agentId: agent.id });
    expect(d.notes).toBeNull();
    expect(d.noteEntries.map((e) => [e.body, e.agentName, e.subtaskId])).toEqual([
      ['first', null, null],
      ['second', 'alice', null],
    ]);
    expect(d.noteEntriesTotal).toBe(2);
    expect(d.activity[0]).toMatchObject({
      type: 'note.added',
      payload: { text: 'second', subtaskId: null, entryId: d.noteEntries[1]!.id },
      agentName: 'alice',
    });

    events.length = 0;
    const sub = t.subtasks[0]!;
    const d2 = svc.tasks.addNote(t.id, { text: 'on sub', subtaskId: sub.id });
    expect(d2.subtasks[0]!.notes).toBeNull();
    expect(d2.noteEntries.at(-1)).toMatchObject({ body: 'on sub', subtaskId: sub.id, agentId: null });
    expect(d2.activity[0]).toMatchObject({ subtaskId: sub.id, payload: { text: 'on sub', subtaskId: sub.id } });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['task.changed', 'subtask.changed']));
  });

  it('delete moves the task to the trash (subtasks stay) and records task.deleted', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Doomed', subtasks: ['a', 'b'] });
    svc.tasks.delete(t.id);
    expect(svc.tasks.get(t.id)).toBeNull();
    expect(svc.tasks.get(t.id, { includeDeleted: true })?.deletedAt).toEqual(expect.any(String));
    expect(sqlite.prepare('SELECT count(*) FROM subtasks WHERE deleted_at IS NULL').pluck().get()).toBe(2);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'task.deleted',
      payload: { title: 'Doomed' },
    });
  });

  it('throws NotFoundError for unknown ids', () => {
    const { project } = register();
    expect(svc.tasks.get('nope')).toBeNull();
    expect(() => svc.tasks.update('nope', { title: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.delete('nope')).toThrow(NotFoundError);
    expect(() => svc.tasks.addNote('nope', { text: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: 'nope', title: 'x' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'x', agentId: 'ghost' })).toThrow(NotFoundError);
    expect(() => svc.subtasks.update('nope', { status: 'done' })).toThrow(NotFoundError);
    expect(() => svc.subtasks.add('nope', { titles: ['a'] })).toThrow(NotFoundError);
    // failed mutation leaves nothing behind
    expect(svc.tasks.list(project.id)).toEqual([]);
  });
});

describe('subtasks', () => {
  it('status change promotes a todo parent to in_progress', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
    events.length = 0;
    const sub = svc.subtasks.update(t.subtasks[0]!.id, { status: 'done' }, { agentId: agent.id });
    expect(sub.status).toBe('done');
    const d = svc.tasks.get(t.id)!;
    expect(d.status).toBe('in_progress');
    expect(d.subtaskCounts).toMatchObject({ total: 2, done: 1, todo: 1 });
    const types = d.activity.map((a) => a.type);
    expect(types).toContain('subtask.status_changed');
    expect(d.activity.find((a) => a.type === 'task.status_changed')?.payload).toEqual({
      from: 'todo',
      to: 'in_progress',
    });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['subtask.changed', 'task.changed']));

    // all done does NOT auto-complete the task
    svc.subtasks.update(t.subtasks[1]!.id, { status: 'done' });
    expect(svc.tasks.get(t.id)!.status).toBe('in_progress');
  });

  it('add appends at the end; delete removes and records activity', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    const added = svc.subtasks.add(t.id, { titles: ['b', 'c'] });
    expect(added.map((s) => [s.title, s.position])).toEqual([
      ['b', 2],
      ['c', 3],
    ]);
    svc.subtasks.delete(added[0]!.id);
    expect(svc.subtasks.get(added[0]!.id)?.deletedAt).toEqual(expect.any(String));
    const d = svc.tasks.get(t.id)!;
    expect(d.subtasks.map((s) => s.title)).toEqual(['a', 'c']);
    expect(d.activity[0]).toMatchObject({ type: 'subtask.deleted', payload: { title: 'b' } });
    expect(() => svc.subtasks.delete(added[0]!.id)).toThrow(NotFoundError);
  });
});

describe('subtask model', () => {
  it('round-trips on create / add / sync, update sets and clears it, activity carries it', () => {
    const { project, agent } = register();
    const t = svc.tasks.create(
      { projectId: project.id, title: 'T', subtasks: ['a', { title: 'b', model: 'haiku' }] },
      { agentId: agent.id },
    );
    expect(t.subtasks.map((s) => s.model)).toEqual([null, 'haiku']);
    expect(t.activity.filter((a) => a.type === 'subtask.created').map((a) => a.payload)).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: 'b', model: 'haiku' })]),
    );
    const [c] = svc.subtasks.add(t.id, { titles: [{ title: 'c', model: 'opus' }] }, { agentId: agent.id });
    expect(c!.model).toBe('opus');

    const sub = svc.subtasks.update(t.subtasks[0]!.id, { model: 'sonnet' }, { agentId: agent.id });
    expect(sub.model).toBe('sonnet');
    expect(svc.tasks.get(t.id).activity[0]).toMatchObject({
      type: 'subtask.updated',
      payload: { changed: ['model'], before: { model: null } },
    });
    expect(svc.subtasks.update(sub.id, { model: null }).model).toBeNull();
    expect(() => UpdateSubtaskInput.parse({ model: 'gpt' })).toThrow();

    const synced = svc.subtasks.sync(t.id, {
      items: [
        { title: 'a', status: 'todo', model: 'haiku' },
        { title: 'd', status: 'todo', model: 'opus' },
      ],
    });
    expect(synced.subtasks.find((s) => s.title === 'a')!.model).toBe('haiku');
    expect(synced.subtasks.find((s) => s.title === 'd')!.model).toBe('opus');
  });

  it('list items carry subtaskModels: live subtasks of every status per model, none = no model', () => {
    const { project, agent } = register();
    const t = svc.tasks.create(
      {
        projectId: project.id,
        title: 'mixed',
        subtasks: [
          { title: 'o1', model: 'opus' },
          { title: 'o2', model: 'opus' },
          { title: 's', model: 'sonnet' },
          { title: 'h', model: 'haiku' },
          'plain',
          { title: 'gone', model: 'haiku' },
        ],
      },
      { agentId: agent.id },
    );
    const byTitle = new Map(t.subtasks.map((s) => [s.title, s.id]));
    svc.subtasks.update(byTitle.get('o2')!, { status: 'done' });
    svc.subtasks.update(byTitle.get('s')!, { status: 'in_progress' });
    svc.subtasks.delete(byTitle.get('gone')!); // trashed subtasks are not counted
    const empty = svc.tasks.create({ projectId: project.id, title: 'empty' });
    svc.tasks.update(t.id, { status: 'in_progress' });
    const mixed = { opus: 2, sonnet: 1, haiku: 1, none: 1 };
    const zeros = { opus: 0, sonnet: 0, haiku: 0, none: 0 };

    const list = svc.tasks.list(project.id);
    expect(list.find((x) => x.id === t.id)!.subtaskModels).toEqual(mixed);
    expect(list.find((x) => x.id === empty.id)!.subtaskModels).toEqual(zeros);
    // MCP list items keep it only while the task has subtasks (token economy).
    expect(listItem(list.find((x) => x.id === t.id)!).subtaskModels).toEqual(mixed);
    expect(listItem(list.find((x) => x.id === empty.id)!)).not.toHaveProperty('subtaskModels');
    expect(svc.tasks.get(t.id).subtaskModels).toEqual(mixed);
    const page = svc.tasks.page(project.id, TaskPageQuerySchema.parse({}));
    expect(page.items.map((x) => [x.title, x.subtaskModels])).toEqual([
      ['mixed', mixed],
      ['empty', zeros],
    ]);
    expect(svc.overview.get().tasks.find((x) => x.id === t.id)!.subtaskModels).toEqual(mixed);
    svc.tasks.delete(empty.id);
    expect(svc.tasks.trash(project.id).tasks.find((x) => x.id === empty.id)!.subtaskModels).toEqual(zeros);
  });
});

describe('due dates', () => {
  it('stores dueDate on create and update; null clears; no-op writes nothing; logged with before', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', dueDate: '2026-10-20' }, { agentId: agent.id });
    expect(t.dueDate).toBe('2026-10-20');
    expect(t.activity.find((a) => a.type === 'task.created')?.payload).toMatchObject({ dueDate: '2026-10-20' });
    const plain = svc.tasks.create({ projectId: project.id, title: 'U' });
    expect(plain.dueDate).toBeNull();
    expect(plain.activity.find((a) => a.type === 'task.created')?.payload).not.toHaveProperty('dueDate');

    const updated = svc.tasks.update(t.id, { dueDate: '2026-11-01' }, { agentId: agent.id });
    expect(updated.dueDate).toBe('2026-11-01');
    expect(updated.activity[0]).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['dueDate'], before: { dueDate: '2026-10-20' } },
    });
    const count = updated.activity.length;
    expect(svc.tasks.update(t.id, { dueDate: '2026-11-01' }).activity).toHaveLength(count);
    const cleared = svc.tasks.update(t.id, { dueDate: null });
    expect(cleared.dueDate).toBeNull();
    expect(cleared.activity[0]).toMatchObject({ payload: { changed: ['dueDate'], before: { dueDate: '2026-11-01' } } });
    expect(svc.tasks.list(project.id).find((x) => x.id === t.id)!.dueDate).toBeNull();
    expect(() => UpdateTaskInput.parse({ dueDate: '2026-02-30' })).toThrow();
    expect(() => UpdateTaskInput.parse({ dueDate: 'abc' })).toThrow();
  });
});

describe('estimates and actual time', () => {
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

  it('stores estimates on create (task and {title, estimate} steps) and update; null clears; logged in activity', () => {
    const { project, agent } = register();
    const t = svc.tasks.create(
      { projectId: project.id, title: 'T', estimate: 'M', subtasks: ['a', { title: 'b', estimate: 45 }] },
      { agentId: agent.id },
    );
    expect(t.estimate).toBe('M');
    expect(t.subtasks.map((s) => s.estimate)).toEqual([null, 45]);
    expect(t.activity.find((a) => a.type === 'task.created')?.payload).toMatchObject({ estimate: 'M' });

    const updated = svc.tasks.update(t.id, { estimate: 90 }, { agentId: agent.id });
    expect(updated.estimate).toBe(90);
    expect(updated.activity[0]).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['estimate'], before: { estimate: 'M' } },
    });
    expect(svc.tasks.update(t.id, { estimate: null }).estimate).toBeNull();

    const sub = svc.subtasks.update(t.subtasks[0]!.id, { estimate: 'XL' });
    expect(sub.estimate).toBe('XL');
    expect(svc.tasks.list(project.id)[0]!.estimate).toBeNull();
    expect(() => UpdateTaskInput.parse({ estimate: 'XXL' })).toThrow();
    expect(() => UpdateTaskInput.parse({ estimate: 0 })).toThrow();
  });

  it('actualMinutes = time in_progress (blocked time excluded), else the summed subtask effort', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-05-01T10:00:00.000Z');
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', estimate: 'S', subtasks: ['a', 'b'] });
    const other = svc.tasks.create({ projectId: project.id, title: 'U', subtasks: ['x'] });
    expect(svc.tasks.get(t.id)).toMatchObject({ actualMinutes: null, actualSource: null, subtaskActualMinutes: {} });

    svc.tasks.claim(t.id, agent.id);
    at('2026-05-01T10:30:00.000Z');
    svc.tasks.update(t.id, { status: 'blocked' }, { agentId: agent.id });
    at('2026-05-01T12:00:00.000Z');
    svc.tasks.update(t.id, { status: 'in_progress' }, { agentId: agent.id });
    at('2026-05-01T12:15:00.000Z');
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    at('2026-05-01T15:00:00.000Z');
    expect(svc.tasks.get(t.id)).toMatchObject({ actualMinutes: 45, actualSource: 'activity' });
    expect(svc.tasks.list(project.id).find((x) => x.id === t.id)?.actualMinutes).toBe(45);

    // Never in progress: the measured effort of its subtasks.
    svc.subtasks.update(other.subtasks[0]!.id, { effort: { seconds: 600 } });
    expect(svc.tasks.get(other.id)).toMatchObject({ actualMinutes: 10, actualSource: 'effort' });
  });

  it('subtaskActualMinutes: measured effort first, else time in_progress', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-05-01T10:00:00.000Z');
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c'] });
    const [a, b] = t.subtasks;
    svc.subtasks.update(a!.id, { status: 'in_progress' }, { agentId: agent.id });
    at('2026-05-01T10:20:00.000Z');
    svc.subtasks.update(a!.id, { status: 'done' }, { agentId: agent.id });
    svc.subtasks.update(b!.id, { status: 'in_progress', effort: { seconds: 300 } }, { agentId: agent.id });
    at('2026-05-01T11:00:00.000Z');
    expect(svc.tasks.get(t.id)!.subtaskActualMinutes).toEqual({ [a!.id]: 20, [b!.id]: 5 });
  });
});

describe('subtask effort', () => {
  it('stores the effort stamped with measuredAt + agent, records subtask.updated, never changes a status', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-05-01T10:00:00.000Z'));
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
    const subId = t.subtasks[0]!.id;
    events.length = 0;
    const sub = svc.subtasks.update(
      subId,
      { effort: { seconds: 90, inputTokens: 1200, outputTokens: 300 } },
      { agentId: agent.id },
    );
    const effort = {
      seconds: 90,
      inputTokens: 1200,
      outputTokens: 300,
      measuredAt: '2026-05-01T10:00:00.000Z',
      agentId: agent.id,
    };
    expect(sub.effort).toEqual(effort);
    expect(sub.status).toBe('todo');
    const d = svc.tasks.get(t.id)!;
    // A todo parent is not promoted: an effort write is no status change.
    expect(d.status).toBe('todo');
    expect(d.activity.map((a) => a.type)).not.toContain('subtask.status_changed');
    expect(d.activity[0]).toMatchObject({
      type: 'subtask.updated',
      subtaskId: subId,
      agentId: agent.id,
      payload: { changed: ['effort'], effort },
    });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['subtask.changed']));

    // Without an actor (UI / REST without the header) the agent is null.
    expect(svc.subtasks.update(subId, { effort: { seconds: 5 } }).effort).toEqual({
      seconds: 5,
      measuredAt: expect.any(String),
      agentId: null,
    });
  });

  it('null clears (activity with effort null); clearing an unmeasured subtask writes nothing', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    const subId = t.subtasks[0]!.id;
    const before = svc.tasks.get(t.id)!.activity.length;
    events.length = 0;
    expect(svc.subtasks.update(subId, { effort: null }).effort).toBeNull();
    expect(svc.tasks.get(t.id)!.activity.length).toBe(before);
    expect(events).toEqual([]);

    svc.subtasks.update(subId, { effort: { seconds: 10 } });
    const cleared = svc.subtasks.update(subId, { effort: null });
    expect(cleared.effort).toBeNull();
    expect(svc.tasks.get(t.id)!.activity[0]).toMatchObject({
      type: 'subtask.updated',
      payload: { changed: ['effort'], effort: null },
    });
  });

  it('effort and a status change in one PATCH: both rows, the parent promoted by the status only', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.subtasks.update(t.subtasks[0]!.id, { status: 'done', effort: { seconds: 3 } }, { agentId: agent.id });
    const d = svc.tasks.get(t.id)!;
    expect(d.status).toBe('in_progress');
    expect(d.activity.map((a) => a.type)).toEqual(
      expect.arrayContaining(['subtask.status_changed', 'subtask.updated', 'task.status_changed']),
    );
  });

  it('TaskDetail.effort sums the live subtasks (null when none is measured)', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c', 'd'] });
    expect(svc.tasks.get(t.id)!.effort).toBeNull();
    const [a, b, c, d] = t.subtasks;
    svc.subtasks.update(a!.id, { effort: { seconds: 60, inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000 } });
    svc.subtasks.update(b!.id, { effort: { seconds: 30, outputTokens: 5 } });
    svc.subtasks.update(c!.id, { effort: { seconds: 15 } });
    svc.subtasks.update(d!.id, { effort: { seconds: 999, inputTokens: 999 } });
    svc.subtasks.delete(d!.id);
    expect(svc.tasks.get(t.id)!.effort).toEqual({
      seconds: 105,
      inputTokens: 100,
      outputTokens: 15,
      cacheReadTokens: 1000,
      measured: 3,
      withTokens: 2,
      costUsd: null,
    });
  });

  it('TaskDetail.effort.costUsd prices the entries whose model has a price', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c'] });
    const [a, b, c] = t.subtasks;
    svc.subtasks.update(a!.id, {
      effort: {
        seconds: 1,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 1_000_000,
        model: 'claude-sonnet-5',
      },
    });
    svc.subtasks.update(b!.id, { effort: { seconds: 1, inputTokens: 1_000_000, model: 'unknown-model' } });
    svc.subtasks.update(c!.id, { effort: { seconds: 1, inputTokens: 1_000_000, model: 'claude-haiku-4-5' } });
    expect(svc.tasks.get(t.id)!.effort?.costUsd).toBe(4.2);
  });
});

describe('subtasks.sync', () => {
  const setup = (status: 'todo' | 'in_progress' = 'in_progress') => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', status, subtasks: ['a', 'b', 'c'] });
    events.length = 0;
    return { project, agent, t };
  };
  const activityCount = (taskId: string) => svc.tasks.get(taskId)!.activity.length;

  it('matches by trimmed, case-sensitive title and updates only changed statuses', () => {
    const { agent, t } = setup();
    const before = activityCount(t.id);
    const d = svc.subtasks.sync(
      t.id,
      {
        items: [
          { title: '  a ', status: 'done' },
          { title: 'b', status: 'todo' },
          { title: 'C', status: 'todo' },
        ],
      },
      { agentId: agent.id },
    );
    // 'C' does not match 'c' (case-sensitive) -> created; 'c' left untouched without prune.
    expect(d.subtasks.map((s) => [s.title, s.status, s.position])).toEqual([
      ['a', 'done', 1],
      ['b', 'todo', 2],
      ['c', 'todo', 3],
      ['C', 'todo', 4],
    ]);
    const fresh = d.activity.slice(0, d.activity.length - before);
    expect(fresh.map((a) => a.type).sort()).toEqual(['subtask.created', 'subtask.status_changed']);
    expect(fresh.find((a) => a.type === 'subtask.status_changed')).toMatchObject({
      subtaskId: t.subtasks[0]!.id,
      agentName: 'alice',
      payload: { from: 'todo', to: 'done' },
    });
    const subEvents = events.filter((e) => e.type === 'subtask.changed').map((e) => e.subtaskId);
    expect(subEvents).toHaveLength(2);
    expect(subEvents).toContain(t.subtasks[0]!.id);
    expect(events.filter((e) => e.type === 'task.changed')).toHaveLength(1);
  });

  it('creates unmatched items at the end in item order, with their status; duplicates match once', () => {
    const { t } = setup();
    const d = svc.subtasks.sync(t.id, {
      items: [
        { title: 'x', status: 'in_progress' },
        { title: 'a', status: 'todo' },
        { title: 'a', status: 'blocked' },
        { title: 'y', status: 'todo' },
      ],
    });
    expect(d.subtasks.map((s) => [s.title, s.status, s.position])).toEqual([
      ['a', 'todo', 1],
      ['b', 'todo', 2],
      ['c', 'todo', 3],
      ['x', 'in_progress', 4],
      ['a', 'blocked', 5],
      ['y', 'todo', 6],
    ]);
    expect(d.activity.filter((a) => a.type === 'subtask.created').map((a) => a.payload.title)).toEqual(
      expect.arrayContaining(['x', 'a', 'y']),
    );
  });

  it('prune deletes subtasks not in items; without prune they are kept', () => {
    const { t } = setup();
    const kept = svc.subtasks.sync(t.id, { items: [{ title: 'b', status: 'todo' }] });
    expect(kept.subtasks.map((s) => s.title)).toEqual(['a', 'b', 'c']);
    const pruned = svc.subtasks.sync(t.id, { items: [{ title: 'b', status: 'done' }], prune: true });
    expect(pruned.subtasks.map((s) => [s.title, s.status])).toEqual([['b', 'done']]);
    const deleted = pruned.activity.filter((a) => a.type === 'subtask.deleted').map((a) => a.payload.title);
    expect(deleted.sort()).toEqual(['a', 'c']);
    expect(events.filter((e) => e.type === 'subtask.changed')).toHaveLength(3);
  });

  it('a no-op sync writes no activity and emits no events', () => {
    const { agent, t } = setup();
    const before = activityCount(t.id);
    const d = svc.subtasks.sync(
      t.id,
      {
        items: [
          { title: 'a', status: 'todo' },
          { title: 'b', status: 'todo' },
        ],
      },
      { agentId: agent.id },
    );
    expect(d.activity).toHaveLength(before);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
    expect(svc.subtasks.sync(t.id, { items: [] }).activity).toHaveLength(before);
  });

  it('promotes a todo parent to in_progress once; creating todo items alone does not', () => {
    const { t } = setup('todo');
    const onlyNew = svc.subtasks.sync(t.id, { items: [{ title: 'd', status: 'todo' }] });
    expect(onlyNew.status).toBe('todo');

    const d = svc.subtasks.sync(t.id, {
      items: [
        { title: 'a', status: 'done' },
        { title: 'b', status: 'in_progress' },
      ],
    });
    expect(d.status).toBe('in_progress');
    const promotions = d.activity.filter((a) => a.type === 'task.status_changed');
    expect(promotions).toHaveLength(1);
    expect(promotions[0]!.payload).toEqual({ from: 'todo', to: 'in_progress' });
  });

  it('a new non-todo item also promotes a todo parent', () => {
    const { t } = setup('todo');
    expect(svc.subtasks.sync(t.id, { items: [{ title: 'z', status: 'in_progress' }] }).status).toBe('in_progress');
  });

  it('throws NotFoundError for an unknown task without emitting', () => {
    expect(() => svc.subtasks.sync('nope', { items: [{ title: 'a', status: 'done' }] })).toThrow(NotFoundError);
    expect(events).toEqual([]);
  });
});

describe('tasks.claim/release', () => {
  const WRITE_EVENTS = ['task.changed', 'activity.added'];
  /** Moves an agent's lastSeenAt into the past (stale once beyond AGENT_STALE_AFTER_MS = 15 min). */
  const lastSeen = (agentId: string, minutesAgo: number) =>
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), agentId);
  const setup = () => {
    const a = register('alice');
    const b = register('bob');
    const task = svc.tasks.create({ projectId: a.project.id, title: 'T' });
    events.length = 0;
    return { a: a.agent, b: b.agent, project: a.project, task };
  };
  const types = (taskId: string) => svc.activity.listForTask(taskId, 50).map((x) => x.type);

  it('claim assigns an unassigned todo task, sets in_progress, records task.claimed + task.status_changed, emits task.changed', () => {
    const { a, project, task } = setup();
    const d = svc.tasks.claim(task.id, a.id);
    expect(d).toMatchObject({ assignedAgentId: a.id, status: 'in_progress' });
    expect(d.assignedAgent?.name).toBe('alice');
    const acts = svc.activity.listForTask(task.id, 50);
    expect(acts.find((x) => x.type === 'task.claimed')).toMatchObject({
      agentId: a.id,
      payload: { previousAgentId: null, stale: false },
    });
    expect(acts.find((x) => x.type === 'task.status_changed')?.payload).toEqual({ from: 'todo', to: 'in_progress' });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id, status: 'in_progress', from: 'todo' },
    ]);
  });

  it('claim of an unassigned in_progress task keeps the status and records only task.claimed', () => {
    const { a, task } = setup();
    svc.tasks.update(task.id, { status: 'in_progress' });
    const before = types(task.id).length;
    svc.tasks.claim(task.id, a.id);
    const after = types(task.id);
    expect(after.slice(0, after.length - before)).toEqual(['task.claimed']);
  });

  it('claim is idempotent for the current holder (no activity, no events on repeat)', () => {
    const { a, task } = setup();
    svc.tasks.claim(task.id, a.id);
    const before = types(task.id);
    events.length = 0;
    const again = svc.tasks.claim(task.id, a.id);
    expect(again).toMatchObject({ assignedAgentId: a.id, status: 'in_progress' });
    expect(types(task.id)).toEqual(before);
    expect(events.filter((e) => WRITE_EVENTS.includes(e.type))).toEqual([]);
  });

  it('claim by the holder of an assigned todo task moves it to in_progress without task.claimed', () => {
    const { a, project } = setup();
    const own = svc.tasks.create({ projectId: project.id, title: 'mine', agentId: a.id });
    svc.tasks.claim(own.id, a.id);
    expect(types(own.id)).not.toContain('task.claimed');
    expect(types(own.id)[0]).toBe('task.status_changed');
  });

  it('claim of a task held by a live agent throws ConflictError and writes nothing', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    const before = types(task.id);
    events.length = 0;
    expect(() => svc.tasks.claim(task.id, b.id)).toThrow(/^Task is held by alice \(last seen /);
    expect(() => svc.tasks.claim(task.id, b.id)).toThrow(ConflictError);
    expect(svc.tasks.get(task.id)?.assignedAgentId).toBe(a.id);
    expect(types(task.id)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('claim takes over a task held by a stale agent (payload previousAgentId, stale: true)', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    lastSeen(a.id, 16);
    const d = svc.tasks.claim(task.id, b.id);
    expect(d.assignedAgentId).toBe(b.id);
    expect(svc.activity.listForTask(task.id, 1)[0]).toMatchObject({
      type: 'task.claimed',
      agentId: b.id,
      payload: { previousAgentId: a.id, stale: true },
    });
    // the claim refreshed bob, so alice cannot take it back while bob is live
    expect(() => svc.tasks.claim(task.id, a.id)).toThrow(/held by bob/);
  });

  it('claim rejects done and blocked tasks, and agents from another project', () => {
    const { a, project } = setup();
    const done = svc.tasks.create({ projectId: project.id, title: 'd', status: 'done' });
    const blocked = svc.tasks.create({ projectId: project.id, title: 'b', status: 'blocked' });
    expect(() => svc.tasks.claim(done.id, a.id)).toThrow('Task is done');
    expect(() => svc.tasks.claim(blocked.id, a.id)).toThrow('Task is blocked; set it to todo or in_progress first');
    const stranger = register('carol', 'other').agent;
    expect(() => svc.tasks.claim(blocked.id, stranger.id)).toThrow('Agent belongs to another project');
  });

  it('claim throws NotFoundError for unknown task or agent', () => {
    const { a, task } = setup();
    expect(() => svc.tasks.claim('nope', a.id)).toThrow(NotFoundError);
    expect(() => svc.tasks.claim(task.id, 'ghost')).toThrow(NotFoundError);
  });

  it('release unassigns, moves in_progress to todo, keeps blocked, appends the note', () => {
    const { a, project, task } = setup();
    svc.tasks.claim(task.id, a.id);
    events.length = 0;
    expect(svc.tasks.release(task.id, a.id, 'Stopped after step 2.')).toEqual({ taskId: task.id, status: 'todo' });
    const d = svc.tasks.get(task.id)!;
    expect(d).toMatchObject({ assignedAgentId: null, status: 'todo' });
    expect(d.notes).toBeNull();
    expect(d.noteEntries).toEqual([expect.objectContaining({ body: 'Stopped after step 2.', agentId: a.id })]);
    const acts = svc.activity.listForTask(task.id, 3);
    expect(acts.map((x) => x.type).sort()).toEqual(['note.added', 'task.released', 'task.status_changed']);
    expect(acts.find((x) => x.type === 'task.released')?.payload).toEqual({
      statusFrom: 'in_progress',
      statusTo: 'todo',
    });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo', from: 'in_progress' },
    ]);

    const blocked = svc.tasks.create({ projectId: project.id, title: 'b', agentId: a.id, status: 'blocked' });
    expect(svc.tasks.release(blocked.id, a.id)).toEqual({ taskId: blocked.id, status: 'blocked' });
    expect(svc.tasks.get(blocked.id)).toMatchObject({ assignedAgentId: null, status: 'blocked', notes: null });
    expect(types(blocked.id)).not.toContain('task.status_changed');
  });

  it('release leaves subtasks untouched', () => {
    const { a, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'with subs', subtasks: ['one'], agentId: a.id });
    svc.subtasks.update(t.subtasks[0]!.id, { status: 'in_progress' });
    svc.tasks.release(t.id, a.id);
    expect(svc.tasks.get(t.id)?.subtasks[0]?.status).toBe('in_progress');
  });

  it('release by a non-holder or of a done task throws ConflictError', () => {
    const { a, b, project, task } = setup();
    expect(() => svc.tasks.release(task.id, a.id)).toThrow('Task is not assigned to you');
    svc.tasks.claim(task.id, a.id);
    expect(() => svc.tasks.release(task.id, b.id)).toThrow('Task is not assigned to you');
    const done = svc.tasks.create({ projectId: project.id, title: 'd', agentId: a.id, status: 'done' });
    expect(() => svc.tasks.release(done.id, a.id)).toThrow('Task is done');
    expect(() => svc.tasks.release('nope', a.id)).toThrow(NotFoundError);
  });

  it('update with an agent actor cannot reassign a task held by a live agent; UI actor can', () => {
    const { a, b, task } = setup();
    svc.tasks.claim(task.id, a.id);
    expect(() => svc.tasks.update(task.id, { assignedAgentId: b.id }, { agentId: b.id })).toThrow(
      'Task is held by alice; use claim_task',
    );
    expect(() => svc.tasks.update(task.id, { assignedAgentId: null }, { agentId: b.id })).toThrow(ConflictError);
    // other fields stay writable for any agent
    expect(svc.tasks.update(task.id, { title: 'T2' }, { agentId: b.id }).title).toBe('T2');
    // the holder may hand it over, a stale holder loses the protection, and the UI is never guarded
    expect(svc.tasks.update(task.id, { assignedAgentId: b.id }, { agentId: a.id }).assignedAgentId).toBe(b.id);
    lastSeen(b.id, 20);
    expect(svc.tasks.update(task.id, { assignedAgentId: a.id }, { agentId: a.id }).assignedAgentId).toBe(a.id);
    expect(svc.tasks.update(task.id, { assignedAgentId: null }).assignedAgentId).toBeNull();
  });

  it('register returns claimableTasks (unassigned, own, stale-held; no blocked/done/live-held) and otherOpenCount', () => {
    const { a, b, project } = setup();
    const p = project.id;
    svc.tasks.create({ projectId: p, title: 'unassigned' });
    svc.tasks.create({ projectId: p, title: 'live-held', agentId: b.id, status: 'in_progress' });
    const staleHeld = svc.tasks.create({ projectId: p, title: 'stale-held' });
    svc.tasks.create({ projectId: p, title: 'blocked', status: 'blocked' });
    svc.tasks.create({ projectId: p, title: 'done', status: 'done' });
    const carol = register('carol').agent;
    svc.tasks.claim(staleHeld.id, carol.id);
    svc.tasks.create({ projectId: p, title: 'own', agentId: a.id });
    lastSeen(carol.id, 30);

    const r = register('alice');
    expect(r.claimableTasks.map((t) => t.title)).toEqual(['own', 'T', 'unassigned', 'stale-held']);
    expect(r.otherOpenCount).toBe(2); // blocked + live-held
  });
});

describe('task dependencies', () => {
  const setup = () => {
    const { agent, project } = register();
    const a = svc.tasks.create({ projectId: project.id, title: 'A' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    events.length = 0;
    return { agent, project, a, b, actor: { agentId: agent.id } };
  };
  const depActs = (taskId: string) =>
    svc.activity.listForTask(taskId, 50).filter((x) => x.type === 'task.dependencies_changed');
  const edgeCount = () => sqlite.prepare('SELECT COUNT(*) FROM task_dependencies').pluck().get();

  it('create with blockedBy stores edges and returns blockedBy / isReady', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [b.id, a.id, b.id] });
    expect(c).toMatchObject({ blockedBy: [b.id, a.id], isReady: false });
    expect(c.blockedByTasks).toEqual([
      { id: b.id, key: expect.any(String), title: 'B', status: 'todo' },
      { id: a.id, key: expect.any(String), title: 'A', status: 'todo' },
    ]);
    expect(depActs(c.id).map((x) => x.payload)).toEqual([{ added: [b.id, a.id], removed: [] }]);
    const listed = svc.tasks.list(project.id);
    expect(listed.find((t) => t.id === a.id)).toMatchObject({ blockedBy: [], isReady: true });
    expect(listed.find((t) => t.id === c.id)).toMatchObject({ blockedBy: [b.id, a.id], isReady: false });
  });

  it('update blockedBy replaces the set and records task.dependencies_changed {added, removed}; same set is a no-op', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const d = svc.tasks.update(c.id, { blockedBy: [b.id] });
    expect(d.blockedBy).toEqual([b.id]);
    expect(depActs(c.id)[0]?.payload).toEqual({ added: [b.id], removed: [a.id] });
    events.length = 0;
    svc.tasks.update(c.id, { blockedBy: [b.id, b.id] });
    expect(depActs(c.id)).toHaveLength(2);
    expect(events).toEqual([]);
    expect(svc.tasks.update(c.id, { blockedBy: [] })).toMatchObject({ blockedBy: [], isReady: true });
  });

  it('rejects self, cross-project and unknown ids without writing', () => {
    const { a, b } = setup();
    const other = svc.tasks.create({ projectId: svc.projects.create({ name: 'other' }).id, title: 'X' });
    events.length = 0;
    expect(() => svc.tasks.update(a.id, { blockedBy: [a.id] })).toThrow(/cannot depend on itself/);
    expect(() => svc.tasks.update(a.id, { blockedBy: [b.id, other.id] })).toThrow(ConflictError);
    expect(() => svc.tasks.update(a.id, { blockedBy: [b.id, 'nope'] })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: a.projectId, title: 'Z', blockedBy: ['nope'] })).toThrow(NotFoundError);
    expect(svc.tasks.list(a.projectId).map((t) => t.title)).toEqual(['A', 'B']);
    expect(edgeCount()).toBe(0);
    expect(events).toEqual([]);
  });

  it('rejects a cycle A -> B -> C -> A with the path in the message', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C' });
    svc.tasks.update(a.id, { blockedBy: [b.id] });
    svc.tasks.update(b.id, { blockedBy: [c.id] });
    expect(() => svc.tasks.update(c.id, { blockedBy: [a.id] })).toThrow(
      `Dependency cycle: #${c.id} -> #${a.id} -> #${b.id} -> #${c.id}`,
    );
    expect(svc.tasks.get(c.id)?.blockedBy).toEqual([]);
  });

  it('isReady flips when a prerequisite becomes done or is reopened; emits task.changed for dependents', () => {
    const { project, a } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const dependentChanged = { type: 'task.changed', projectId: project.id, taskId: c.id, status: 'todo' };
    events.length = 0;
    svc.tasks.update(a.id, { status: 'done' });
    expect(svc.tasks.get(c.id)?.isReady).toBe(true);
    expect(events).toContainEqual(dependentChanged);
    events.length = 0;
    svc.tasks.update(a.id, { status: 'todo' });
    expect(svc.tasks.get(c.id)?.isReady).toBe(false);
    expect(events).toContainEqual(dependentChanged);
    events.length = 0;
    svc.tasks.update(a.id, { status: 'in_progress' });
    expect(events).not.toContainEqual(dependentChanged);
  });

  it('agent cannot move a not-ready task to in_progress (update, create with status, claim); UI actor can', () => {
    const { project, a, b, actor, agent } = setup();
    svc.tasks.update(b.id, { blockedBy: [a.id] });
    expect(() => svc.tasks.update(b.id, { status: 'in_progress' }, actor)).toThrow(
      `Task #${b.id} is waiting on: #${a.id} 'A' (todo); finish those first or pick a task with isReady: true`,
    );
    expect(() => svc.tasks.claim(b.id, agent.id)).toThrow(/waiting on/);
    expect(() =>
      svc.tasks.create(
        { projectId: project.id, title: 'D', status: 'in_progress', blockedBy: [a.id], agentId: agent.id },
        actor,
      ),
    ).toThrow(ConflictError);
    expect(svc.tasks.list(project.id).map((t) => t.title)).toEqual(['A', 'B']);
    expect(svc.tasks.get(b.id)?.status).toBe('todo');
    // Not gated: other statuses, assignment, and the UI.
    expect(svc.tasks.update(b.id, { status: 'blocked' }, actor).status).toBe('blocked');
    expect(svc.tasks.update(b.id, { assignedAgentId: agent.id }, actor).assignedAgentId).toBe(agent.id);
    expect(svc.tasks.update(b.id, { status: 'in_progress' })).toMatchObject({ status: 'in_progress', isReady: false });
    svc.tasks.update(a.id, { status: 'done' });
    svc.tasks.update(b.id, { status: 'todo' });
    expect(svc.tasks.claim(b.id, agent.id).status).toBe('in_progress');
  });

  it('subtask status change / sync by an agent on a not-ready todo task throws ConflictError and rolls back', () => {
    const { project, a, actor } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', subtasks: ['s1'], blockedBy: [a.id] });
    const s1 = c.subtasks[0]!;
    events.length = 0;
    expect(() => svc.subtasks.update(s1.id, { status: 'in_progress' }, actor)).toThrow(ConflictError);
    const items = [
      { title: 's1', status: 'done' as const },
      { title: 'new', status: 'todo' as const },
    ];
    expect(() => svc.subtasks.sync(c.id, { items }, actor)).toThrow(ConflictError);
    const after = svc.tasks.get(c.id)!;
    expect(after.status).toBe('todo');
    expect(after.subtasks.map((s) => [s.title, s.status])).toEqual([['s1', 'todo']]);
    expect(events).toEqual([]);
    // Non-status edits and the UI are not gated.
    expect(svc.subtasks.update(s1.id, { title: 'renamed' }, actor).title).toBe('renamed');
    svc.subtasks.update(s1.id, { status: 'in_progress' });
    expect(svc.tasks.get(c.id)?.status).toBe('in_progress');
  });

  it('deleting a prerequisite hides its edge (dependents become ready); restoring brings it back', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const actsBefore = depActs(c.id).length;
    events.length = 0;
    svc.tasks.delete(a.id);
    expect(svc.tasks.get(c.id)).toMatchObject({ blockedBy: [], isReady: true, blockedByTasks: [] });
    expect(depActs(c.id)).toHaveLength(actsBefore);
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: c.id, status: 'todo' });
    expect(edgeCount()).toBe(1);
    // Replacing blockedBy touches only the live edges; a deleted task cannot become a prerequisite.
    svc.tasks.update(c.id, { blockedBy: [b.id] });
    expect(() => svc.tasks.update(c.id, { blockedBy: [a.id] })).toThrow(/deleted; restore_task to undo/);
    svc.tasks.restore(a.id);
    expect(svc.tasks.get(c.id)).toMatchObject({ isReady: false });
    expect(svc.tasks.get(c.id)!.blockedBy.sort()).toEqual([a.id, b.id].sort());
  });

  it('a cycle through a deleted task is refused; the hidden and replaced edges of the task itself are not', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    svc.tasks.update(a.id, { blockedBy: [b.id] });
    svc.tasks.delete(a.id);
    // C -> A (hidden) -> B: B blocked by C would close a cycle once A is restored.
    expect(() => svc.tasks.update(b.id, { blockedBy: [c.id] })).toThrow(
      `Dependency cycle: #${b.id} -> #${c.id} -> #${a.id} -> #${b.id}`,
    );
    // C's own hidden edge to A and the live edges it replaces never count as a cycle.
    svc.tasks.update(c.id, { blockedBy: [b.id] });
    svc.tasks.update(c.id, { blockedBy: [] });
    expect(svc.tasks.get(c.id)?.blockedBy).toEqual([]);
  });

  it('register lists only ready tasks in claimableTasks and counts the rest in otherOpenCount', () => {
    const { project, a } = setup();
    svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    const r = register();
    expect(r.claimableTasks.map((t) => [t.title, t.isReady, t.blockedBy])).toEqual([
      ['A', true, []],
      ['B', true, []],
    ]);
    expect(r.otherOpenCount).toBe(1);
  });

  it('get returns blockedByTasks and blocks', () => {
    const { project, a, b } = setup();
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [a.id] });
    svc.tasks.update(b.id, { blockedBy: [a.id] });
    svc.tasks.update(a.id, { status: 'done' });
    expect(svc.tasks.get(a.id)?.blocks).toEqual([
      { id: b.id, key: expect.any(String), title: 'B', status: 'todo' },
      { id: c.id, key: expect.any(String), title: 'C', status: 'todo' },
    ]);
    expect(svc.tasks.get(c.id)?.blockedByTasks).toEqual([
      { id: a.id, key: expect.any(String), title: 'A', status: 'done' },
    ]);
  });
});

describe('tasks.createMany (bulk create)', () => {
  it('an agent plans todo (and blocked) tasks waiting on an in_progress or todo task: only in_progress items are gated', () => {
    const { agent, project } = register();
    const running = svc.tasks.create({ projectId: project.id, title: 'Running', status: 'in_progress' });
    const res = svc.tasks.createMany(
      {
        projectId: project.id,
        agentId: agent.id,
        tasks: [
          { key: 'a', title: 'After running', blockedBy: [running.id] },
          { title: 'After a', blockedBy: ['a'], status: 'blocked' },
        ],
      },
      { agentId: agent.id },
    );
    expect(res.tasks.map((t) => [t.title, t.status, t.isReady])).toEqual([
      ['After running', 'todo', false],
      ['After a', 'blocked', false],
    ]);
    expect(
      svc.tasks.create(
        { projectId: project.id, title: 'Single', blockedBy: [running.id], agentId: agent.id },
        { agentId: agent.id },
      ),
    ).toMatchObject({ status: 'todo', isReady: false });
  });

  const counts = () => ({
    tasks: sqlite.prepare('SELECT COUNT(*) FROM tasks').pluck().get(),
    subtasks: sqlite.prepare('SELECT COUNT(*) FROM subtasks').pluck().get(),
    activity: sqlite.prepare('SELECT COUNT(*) FROM activity').pluck().get(),
    edges: sqlite.prepare('SELECT COUNT(*) FROM task_dependencies').pluck().get(),
  });

  it('creates every task in input order at consecutive positions, with subtasks, template, milestone and activity', () => {
    const { agent, project } = register();
    svc.projects.update(project.id, { definitionOfDone: [] });
    svc.tasks.create({ projectId: project.id, title: 'Existing' });
    svc.templates.create(project.id, { name: 'feature', subtasks: ['Write tests'] });
    svc.milestones.create(project.id, { name: 'v1' });
    events.length = 0;
    const res = svc.tasks.createMany(
      {
        projectId: project.id,
        agentId: agent.id,
        tasks: [
          { title: 'One', subtasks: ['a', 'b'], template: 'feature' },
          { title: 'Two', description: 'second', milestone: 'v1' },
          { key: 'three', title: 'Three', status: 'done' },
        ],
      },
      { agentId: agent.id },
    );
    expect(res.tasks.map((t) => [t.key, t.title, t.status, t.position, t.isReady])).toEqual([
      [undefined, 'One', 'todo', 2, true],
      [undefined, 'Two', 'todo', 3, true],
      ['three', 'Three', 'done', 4, true],
    ]);
    expect(res.tasks[0]).not.toHaveProperty('key');
    const one = svc.tasks.mustGet(res.tasks[0]!.id);
    expect(one.subtasks.map((s) => s.title)).toEqual(['a', 'b', 'Write tests']);
    expect(res.tasks[0]!.subtaskIds).toEqual(one.subtasks.map((s) => s.id));
    expect(one).toMatchObject({ assignedAgentId: agent.id });
    expect(one.activity.map((a) => a.type).sort()).toEqual([
      'subtask.created',
      'subtask.created',
      'subtask.created',
      'task.created',
    ]);
    expect(one.activity.find((a) => a.type === 'task.created')).toMatchObject({
      agentName: 'alice',
      payload: { title: 'One', subtaskCount: 3, status: 'todo', template: 'feature' },
    });
    expect(svc.tasks.mustGet(res.tasks[1]!.id)).toMatchObject({
      description: 'second',
      milestoneId: expect.any(String),
    });
    expect(svc.tasks.mustGet(res.tasks[2]!.id).dodCheck).toBeNull();
    expect(svc.tasks.list(project.id).map((t) => t.title)).toEqual(['Existing', 'One', 'Two', 'Three']);
  });

  it('emits one task.changed + one activity.added for the project, after commit', () => {
    const { agent, project } = register();
    events.length = 0;
    const inTx: boolean[] = [];
    bus.subscribe(() => inTx.push(sqlite.inTransaction));
    svc.tasks.createMany(
      {
        projectId: project.id,
        agentId: agent.id,
        tasks: [
          { key: 'a', title: 'A', subtasks: ['x', 'y'] },
          { key: 'b', title: 'B', blockedBy: ['a'] },
          { title: 'C', blockedBy: ['a', 'b'] },
        ],
      },
      { agentId: agent.id },
    );
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([
      { type: 'task.changed', projectId: project.id },
      { type: 'activity.added', projectId: project.id },
    ]);
    expect(inTx.every((v) => v === false)).toBe(true);
    // Activity rows are still written: 3 task.created + 2 subtask.created + 2 task.dependencies_changed.
    const types = svc.activity.listForProject(project.id, 50).map((a) => a.type);
    expect(types.filter((t) => t.startsWith('task.') || t.startsWith('subtask.'))).toHaveLength(7);
  });

  it('resolves blockedBy keys of earlier and later items and existing task ids', () => {
    const { project } = register();
    const existing = svc.tasks.create({ projectId: project.id, title: 'Existing' });
    const res = svc.tasks.createMany({
      projectId: project.id,
      tasks: [
        { key: 'ui', title: 'UI', blockedBy: ['api', existing.id] },
        { key: 'api', title: 'API', blockedBy: ['schema'] },
        { key: 'schema', title: 'Schema' },
        { title: 'Docs', blockedBy: ['ui'] },
      ],
    });
    const [ui, api, schema, docs] = res.tasks;
    expect(ui).toMatchObject({ blockedBy: [api!.id, existing.id], isReady: false });
    expect(api).toMatchObject({ blockedBy: [schema!.id], isReady: false });
    expect(schema).toMatchObject({ blockedBy: [], isReady: true });
    expect(docs).toMatchObject({ blockedBy: [ui!.id], isReady: false });
    expect(svc.tasks.mustGet(schema!.id).blocks.map((t) => t.id)).toEqual([api!.id]);
    expect(svc.activity.listForTask(ui!.id, 10).find((a) => a.type === 'task.dependencies_changed')?.payload).toEqual({
      added: [api!.id, existing.id],
      removed: [],
    });
  });

  it('rolls back the whole batch on any error, writing and emitting nothing', () => {
    const { agent, project } = register();
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.tasks.create({ projectId: other.id, title: 'Foreign' });
    svc.tasks.create({ projectId: project.id, title: 'Existing' });
    const before = counts();
    events.length = 0;
    const attempt = (tasks: Parameters<typeof svc.tasks.createMany>[0]['tasks'], agentId?: string) =>
      svc.tasks.createMany(
        { projectId: project.id, tasks, ...(agentId ? { agentId } : {}) },
        agentId ? { agentId } : undefined,
      );

    expect(() => attempt([{ title: 'A' }, { title: 'B', blockedBy: ['missing'] }])).toThrow(NotFoundError);
    expect(() => attempt([{ key: 'a', title: 'A', blockedBy: ['a'] }])).toThrow(/cannot depend on itself/);
    expect(() =>
      attempt([
        { key: 'a', title: 'A', blockedBy: ['c'] },
        { key: 'b', title: 'B', blockedBy: ['a'] },
        { key: 'c', title: 'C', blockedBy: ['b'] },
      ]),
    ).toThrow(/Dependency cycle/);
    expect(() => attempt([{ title: 'A', blockedBy: [foreign.id] }])).toThrow(/belongs to another project/);
    expect(() => attempt([{ title: 'A' }, { title: 'B', template: 'nope' }])).toThrow(NotFoundError);
    expect(() => attempt([{ title: 'A' }, { title: 'B', milestone: 'nope' }])).toThrow(NotFoundError);
    expect(() =>
      attempt([
        { key: 'a', title: 'A' },
        { key: 'a', title: 'B' },
      ]),
    ).toThrow(ConflictError);
    // Readiness gate for an agent: in_progress waiting on a batch item.
    expect(() =>
      attempt(
        [
          { key: 'a', title: 'A' },
          { title: 'B', status: 'in_progress', blockedBy: ['a'] },
        ],
        agent.id,
      ),
    ).toThrow(/is waiting on: .*; create it as todo/);
    expect(() => svc.tasks.createMany({ projectId: 'nope', tasks: [{ title: 'A' }] })).toThrow(NotFoundError);

    expect(counts()).toEqual(before);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
    // Positions continue after a rolled-back batch.
    expect(svc.tasks.createMany({ projectId: project.id, tasks: [{ title: 'Next' }] }).tasks[0]!.position).toBe(2);
  });
});

describe('stale agents', () => {
  const MIN = 60_000;
  /** Moves an agent's lastSeenAt `minutesAgo` into the past. */
  const lastSeen = (agentId: string, minutesAgo: number) =>
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - minutesAgo * MIN).toISOString(), agentId);
  const setup = () => {
    const a = register('alice');
    const b = register('bob');
    const project = a.project;
    const t1 = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'T1' }).id, a.agent.id);
    const t2 = svc.tasks.create({ projectId: project.id, title: 'T2', agentId: a.agent.id, status: 'blocked' });
    const done = svc.tasks.create({ projectId: project.id, title: 'D', agentId: a.agent.id, status: 'done' });
    events.length = 0;
    return { a: a.agent, b: b.agent, project, t1, t2, done };
  };
  const projectTypes = (projectId: string) => svc.activity.listForProject(projectId, 100).map((x) => x.type);

  it('sweepStale marks agents past the threshold stale once and records agent.stale + task.orphaned', () => {
    const { a, project, t1, t2 } = setup();
    lastSeen(a.id, 16);
    const nowMs = Date.now();
    const r = svc.agents.sweepStale(15 * MIN, nowMs);
    expect(r).toEqual({ agentIds: [a.id], taskIds: expect.arrayContaining([t1.id, t2.id]) });
    expect(r.taskIds).toHaveLength(2);
    expect(svc.agents.get(a.id)?.staleAt).toBe(new Date(nowMs).toISOString());

    const acts = svc.activity.listForProject(project.id, 100);
    const stale = acts.find((x) => x.type === 'agent.stale');
    expect(stale).toMatchObject({ agentId: a.id, agentName: 'alice', taskId: null });
    expect(stale?.payload).toMatchObject({ name: 'alice', orphanedTaskCount: 2 });
    const orphaned = acts.filter((x) => x.type === 'task.orphaned');
    expect(orphaned.map((x) => x.taskId).sort()).toEqual([t1.id, t2.id].sort());
    expect(orphaned[0]).toMatchObject({ agentId: a.id, payload: { agentName: 'alice' } });

    // Idempotent: a second sweep finds nothing new.
    const before = projectTypes(project.id);
    events.length = 0;
    expect(svc.agents.sweepStale(15 * MIN)).toEqual({ agentIds: [], taskIds: [] });
    expect(projectTypes(project.id)).toEqual(before);
    expect(events).toEqual([]);
  });

  it('sweepStale skips fresh agents, already-stale agents and done tasks; no-op emits nothing', () => {
    const { a, project, done } = setup();
    expect(svc.agents.sweepStale(15 * MIN)).toEqual({ agentIds: [], taskIds: [] });
    expect(events).toEqual([]);
    lastSeen(a.id, 16);
    const r = svc.agents.sweepStale(15 * MIN);
    expect(r.taskIds).not.toContain(done.id);
    expect(svc.activity.listForTask(done.id, 10).map((x) => x.type)).not.toContain('task.orphaned');
    expect(svc.agents.sweepStale(0)).toEqual({ agentIds: [], taskIds: [] });
    expect(projectTypes(project.id).filter((t) => t === 'agent.stale')).toHaveLength(1);
  });

  it('sweepStale emits agent.changed and task.changed after commit, without touching tasks', () => {
    const { a, project, t1, t2 } = setup();
    const updatedAt = svc.tasks.get(t1.id)?.updatedAt;
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'agent.changed', projectId: project.id },
        { type: 'task.changed', projectId: project.id, taskId: t1.id, status: 'in_progress' },
        { type: 'task.changed', projectId: project.id, taskId: t2.id, status: 'blocked' },
      ]),
    );
    expect(svc.tasks.get(t1.id)).toMatchObject({ status: 'in_progress', assignedAgentId: a.id, updatedAt });
  });

  it('orphaned is true only for non-done tasks assigned to a stale agent', () => {
    const { a, project, t1, t2, done } = setup();
    const free = svc.tasks.create({ projectId: project.id, title: 'free' });
    expect(svc.tasks.list(project.id).every((t) => t.orphaned === false)).toBe(true);
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    const byId = new Map(svc.tasks.list(project.id).map((t) => [t.id, t]));
    expect(byId.get(t1.id)?.orphaned).toBe(true);
    expect(byId.get(t2.id)?.orphaned).toBe(true);
    expect(byId.get(done.id)?.orphaned).toBe(false);
    expect(byId.get(free.id)?.orphaned).toBe(false);
    expect(byId.get(t1.id)?.assignedAgent?.staleAt).toEqual(expect.any(String));
    expect(svc.tasks.get(t1.id)?.orphaned).toBe(true);
  });

  it('touch on a stale agent clears staleAt, records agent.resumed and emits task.changed for its open tasks', () => {
    const { a, project, t1, t2 } = setup();
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    const staleSince = svc.agents.get(a.id)?.staleAt;
    events.length = 0;
    const agent = svc.agents.touch(a.id);
    expect(agent?.staleAt).toBeNull();
    expect(Date.now() - Date.parse(agent!.lastSeenAt)).toBeLessThan(5000);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'agent.resumed',
      agentId: a.id,
      payload: { name: 'alice', staleSince },
    });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'agent.changed', projectId: project.id },
        { type: 'task.changed', projectId: project.id, taskId: t1.id, status: 'in_progress' },
        { type: 'task.changed', projectId: project.id, taskId: t2.id, status: 'blocked' },
      ]),
    );
    expect(svc.tasks.get(t1.id)?.orphaned).toBe(false);
  });

  it('touch on a non-stale agent records no activity; unknown ids return null', () => {
    const { a, project } = setup();
    const before = projectTypes(project.id);
    expect(svc.agents.touch(a.id)?.staleAt).toBeNull();
    expect(projectTypes(project.id)).toEqual(before);
    expect(svc.agents.touch('ghost')).toBeNull();
    expect(() => svc.agents.heartbeat('ghost')).toThrow(NotFoundError);
  });

  it('any agent call (update_task with agentId) resumes a stale agent', () => {
    const { a, t1 } = setup();
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    svc.tasks.addNote(t1.id, { text: 'still here' }, { agentId: a.id });
    expect(svc.agents.get(a.id)?.staleAt).toBeNull();
    expect(svc.tasks.get(t1.id)?.orphaned).toBe(false);
  });

  it('register clears staleAt of an existing agent and emits task.changed for its tasks', () => {
    const { a, project, t1 } = setup();
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    events.length = 0;
    const r = register('alice');
    expect(r.agent.staleAt).toBeNull();
    expect(r.claimableTasks.find((t) => t.id === t1.id)?.orphaned).toBe(false);
    expect(events).toContainEqual({
      type: 'task.changed',
      projectId: project.id,
      taskId: t1.id,
      status: 'in_progress',
    });
    expect(projectTypes(project.id)[0]).toBe('agent.registered');
  });

  it('a stale holder makes its task claimable; claiming or unassigning clears orphaned', () => {
    const { a, b, project, t1, t2 } = setup();
    lastSeen(a.id, 16);
    svc.agents.sweepStale(15 * MIN);
    const r = register('bob');
    expect(r.claimableTasks.find((t) => t.id === t1.id)).toMatchObject({ orphaned: true });
    expect(svc.tasks.claim(t1.id, b.id)).toMatchObject({ assignedAgentId: b.id, orphaned: false });
    expect(svc.tasks.update(t2.id, { assignedAgentId: null }).orphaned).toBe(false);
    expect(svc.tasks.list(project.id).some((t) => t.orphaned)).toBe(false);
  });

  it('a staleAt mark counts as stale for claiming even when lastSeenAt is recent', () => {
    const { a, b, t1 } = setup();
    sqlite.prepare('UPDATE agents SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), a.id);
    expect(svc.tasks.claim(t1.id, b.id).assignedAgentId).toBe(b.id);
  });
});

describe('stale threshold config', () => {
  const lastSeen = (agentId: string, minutesAgo: number) =>
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), agentId);
  const withThreshold = (staleAfterMs: number) => {
    const opened = openDb(':memory:');
    sqlite.close();
    sqlite = opened.sqlite;
    svc = createServices(opened.db, bus, { staleAfterMs });
  };

  it('staleAfterMs drives the default sweep and the claim rule consistently', () => {
    withThreshold(5 * 60_000);
    expect(svc.agents.staleAfterMs).toBe(5 * 60_000);
    const a = svc.agents.register({ name: 'alice', project: 'demo' }).agent;
    const b = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
    const t = svc.tasks.create({ projectId: a.projectId, title: 'T', agentId: a.id, status: 'in_progress' });
    lastSeen(a.id, 6);
    expect(svc.agents.register({ name: 'bob', project: 'demo' }).claimableTasks.map((x) => x.id)).toContain(t.id);
    expect(svc.agents.sweepStale().agentIds).toEqual([a.id]);
    expect(svc.tasks.claim(t.id, b.id).assignedAgentId).toBe(b.id);
  });

  it('staleAfterMs 0 turns time-based staleness off', () => {
    withThreshold(0);
    const a = svc.agents.register({ name: 'alice', project: 'demo' }).agent;
    const b = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
    const t = svc.tasks.create({ projectId: a.projectId, title: 'T', agentId: a.id, status: 'in_progress' });
    lastSeen(a.id, 600);
    expect(svc.agents.sweepStale()).toEqual({ agentIds: [], taskIds: [] });
    expect(() => svc.tasks.claim(t.id, b.id)).toThrow(/held by alice/);
  });
});

describe('questions', () => {
  const setup = () => {
    const { agent, project } = register();
    const task = svc.tasks.create({
      projectId: project.id,
      title: 'T',
      subtasks: ['s1'],
      agentId: agent.id,
      status: 'in_progress',
    });
    events.length = 0;
    return { agent, project, task, actor: { agentId: agent.id } };
  };

  it('ask creates an open question, records question.asked, emits question.changed + task.changed', () => {
    const { agent, project, task, actor } = setup();
    const subtaskId = task.subtasks[0]!.id;
    const q = svc.questions.ask(task.id, { question: 'Which DB?', options: ['sqlite', 'pg'], subtaskId }, actor);
    expect(q).toMatchObject({
      projectId: project.id,
      taskId: task.id,
      subtaskId,
      askedByAgentId: agent.id,
      askedByName: 'alice',
      question: 'Which DB?',
      options: ['sqlite', 'pg'],
      status: 'open',
      answer: null,
      answeredByAgentId: null,
      answeredAt: null,
    });
    expect(events).toContainEqual({
      type: 'question.changed',
      projectId: project.id,
      taskId: task.id,
      questionId: q.id,
    });
    expect(events).toContainEqual({
      type: 'task.changed',
      projectId: project.id,
      taskId: task.id,
      status: 'in_progress',
    });
    const detail = svc.tasks.get(task.id)!;
    expect(detail.status).toBe('in_progress');
    expect(detail.activity[0]).toMatchObject({
      type: 'question.asked',
      agentId: agent.id,
      subtaskId,
      payload: { questionId: q.id, question: 'Which DB?', options: ['sqlite', 'pg'] },
    });
  });

  it('ask stores the optional kind (null when omitted) and puts it in the question.asked payload', () => {
    const { task, actor } = setup();
    const withKind = svc.questions.ask(task.id, { question: 'Ship it?', kind: 'approval' }, actor);
    expect(withKind.kind).toBe('approval');
    const plain = svc.questions.ask(task.id, { question: 'Plain?' }, actor);
    expect(plain.kind).toBeNull();
    const detail = svc.tasks.get(task.id)!;
    expect(detail.questions.find((q) => q.id === withKind.id)?.kind).toBe('approval');
    expect(detail.questions.find((q) => q.id === plain.id)?.kind).toBeNull();
    const asked = detail.activity.filter((a) => a.type === 'question.asked');
    expect(asked.find((a) => a.payload.questionId === withKind.id)?.payload.kind).toBe('approval');
    expect(asked.find((a) => a.payload.questionId === plain.id)?.payload).not.toHaveProperty('kind');
  });

  it('ask validates task, subtask ownership, done task (409) and the open-question cap', () => {
    const { project, task, actor } = setup();
    expect(() => svc.questions.ask('nope', { question: 'q' }, actor)).toThrow(NotFoundError);
    const other = svc.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect(() => svc.questions.ask(task.id, { question: 'q', subtaskId: other.subtasks[0]!.id }, actor)).toThrow(
      /Subtask not found/,
    );
    const done = svc.tasks.create({ projectId: project.id, title: 'D', status: 'done' });
    expect(() => svc.questions.ask(done.id, { question: 'q' }, actor)).toThrow(ConflictError);
    for (let i = 0; i < 5; i++) svc.questions.ask(task.id, { question: `q${i}` }, actor);
    expect(() => svc.questions.ask(task.id, { question: 'one too many' }, actor)).toThrow(/5 open questions/);
  });

  it('answer stores answer/answeredAt/answeredBy (null for UI) and rejects a second answer', () => {
    const { project, task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'Go?' }, actor);
    events.length = 0;
    const a = svc.questions.answer(q.id, { answer: 'yes' });
    expect(a).toMatchObject({ status: 'answered', answer: 'yes', answeredByAgentId: null });
    expect(a.answeredAt).toBeTruthy();
    expect(events).toContainEqual({
      type: 'question.changed',
      projectId: project.id,
      taskId: task.id,
      questionId: q.id,
    });
    expect(svc.tasks.get(task.id)!.activity[0]).toMatchObject({
      type: 'question.answered',
      agentId: null,
      payload: { questionId: q.id, answer: 'yes' },
    });
    expect(() => svc.questions.answer(q.id, { answer: 'again' })).toThrow(/already answered/);
    const q2 = svc.questions.ask(task.id, { question: 'Other?' }, actor);
    expect(svc.questions.answer(q2.id, { answer: 'by agent' }, actor).answeredByAgentId).toBe(actor.agentId);
    expect(() => svc.questions.answer('nope', { answer: 'x' })).toThrow(NotFoundError);
  });

  it('cancel with a reason stores it on the question and in the activity payload', () => {
    const { task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'Go?' }, actor);
    const c = svc.questions.cancel(q.id, actor, 'cancelled', 'use X; decided by the user in the main chat');
    expect(c.cancelReason).toBe('use X; decided by the user in the main chat');
    expect(svc.tasks.get(task.id)!.questions[0]?.cancelReason).toBe('use X; decided by the user in the main chat');
    expect(svc.tasks.get(task.id)!.activity[0]).toMatchObject({
      type: 'question.cancelled',
      payload: { reason: 'cancelled', cancelReason: 'use X; decided by the user in the main chat' },
    });
    const plain = svc.questions.cancel(svc.questions.ask(task.id, { question: 'No?' }, actor).id, actor);
    expect(plain.cancelReason).toBeNull();
  });

  it('cancel marks cancelled; cancel after answer -> ConflictError', () => {
    const { task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'Go?' }, actor);
    const c = svc.questions.cancel(q.id, actor);
    expect(c).toMatchObject({ status: 'cancelled', answer: null });
    expect(c.answeredAt).toBeTruthy();
    expect(svc.tasks.get(task.id)!.activity[0]).toMatchObject({
      type: 'question.cancelled',
      payload: { reason: 'cancelled' },
    });
    const q2 = svc.questions.ask(task.id, { question: 'Again?' }, actor);
    svc.questions.answer(q2.id, { answer: 'ok' });
    expect(() => svc.questions.cancel(q2.id)).toThrow(/already answered/);
  });

  it('openQuestions appears in tasks.list, tasks.get, projects.list and register claimableTasks', () => {
    const { agent, project, task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    svc.questions.ask(task.id, { question: 'b' }, actor);
    svc.questions.answer(q.id, { answer: 'x' });
    expect(svc.tasks.list(project.id).find((t) => t.id === task.id)?.openQuestions).toBe(1);
    const detail = svc.tasks.get(task.id)!;
    expect(detail.openQuestions).toBe(1);
    expect(detail.questions.map((x) => x.question)).toEqual(['b', 'a']);
    expect(svc.projects.list().find((p) => p.id === project.id)?.openQuestions).toBe(1);
    const reg = svc.agents.register({ name: agent.name, project: project.name });
    expect(reg.claimableTasks.find((t) => t.id === task.id)?.openQuestions).toBe(1);
    expect(svc.questions.listForProject(project.id, 'open').map((x) => x.question)).toEqual(['b']);
    expect(svc.questions.listForProject(project.id).map((x) => x.question)).toEqual(['b', 'a']);
    expect(() => svc.questions.listForProject('nope')).toThrow(NotFoundError);
  });

  it('setting the task to done cancels open questions with reason task_done in one transaction', () => {
    const { project, task, actor } = setup();
    const q1 = svc.questions.ask(task.id, { question: 'a' }, actor);
    const q2 = svc.questions.ask(task.id, { question: 'b' }, actor);
    svc.questions.answer(q1.id, { answer: 'x' });
    events.length = 0;
    const inTx: boolean[] = [];
    bus.subscribe(() => inTx.push(sqlite.inTransaction));
    const done = svc.tasks.update(task.id, { status: 'done' }, actor);
    expect(done.openQuestions).toBe(0);
    expect(svc.questions.get(q1.id)!.status).toBe('answered');
    expect(svc.questions.get(q2.id)!.status).toBe('cancelled');
    expect(done.activity.find((a) => a.type === 'question.cancelled')).toMatchObject({
      payload: { questionId: q2.id, reason: 'task_done' },
    });
    expect(events).toContainEqual({
      type: 'question.changed',
      projectId: project.id,
      taskId: task.id,
      questionId: q2.id,
    });
    expect(inTx.every((v) => !v)).toBe(true);
    // Re-opening keeps cancelled questions cancelled.
    svc.tasks.update(task.id, { status: 'in_progress' });
    expect(svc.questions.get(q2.id)!.status).toBe('cancelled');
  });

  it('deleting the task keeps its questions (hidden) and emits question.changed for open ones', () => {
    const { project, task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    events.length = 0;
    svc.tasks.delete(task.id);
    expect(svc.questions.get(q.id)).toMatchObject({ status: 'open' });
    expect(events).toContainEqual({
      type: 'question.changed',
      projectId: project.id,
      taskId: task.id,
      questionId: q.id,
    });
    expect(svc.questions.listForProject(project.id)).toEqual([]);
    expect(svc.projects.list().find((p) => p.id === project.id)?.openQuestions).toBe(0);
    expect(() => svc.questions.answer(q.id, { answer: 'x' })).toThrow(/Task not found: .* \(deleted/);
    expect(() => svc.questions.cancel(q.id)).toThrow(NotFoundError);
    expect(() => svc.questions.ask(task.id, { question: 'b' }, actor)).toThrow(NotFoundError);
    svc.tasks.restore(task.id);
    expect(svc.questions.listForProject(project.id).map((x) => x.id)).toEqual([q.id]);
    expect(svc.questions.answer(q.id, { answer: 'x' })).toMatchObject({ status: 'answered' });
  });

  it('a trashed subtask keeps the question link; asking about it fails', () => {
    const { task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'a', subtaskId: task.subtasks[0]!.id }, actor);
    svc.subtasks.delete(task.subtasks[0]!.id);
    expect(svc.questions.get(q.id)).toMatchObject({ status: 'open', subtaskId: task.subtasks[0]!.id });
    expect(() => svc.questions.ask(task.id, { question: 'b', subtaskId: task.subtasks[0]!.id }, actor)).toThrow(
      /Subtask not found: .* \(deleted/,
    );
  });

  it('waitForAnswer resolves immediately for answered/cancelled questions and polls with timeout 0', async () => {
    const { task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    await expect(svc.questions.waitForAnswer(q.id, 0)).resolves.toMatchObject({
      timedOut: true,
      question: { status: 'open' },
    });
    svc.questions.answer(q.id, { answer: 'x' });
    await expect(svc.questions.waitForAnswer(q.id, 60_000)).resolves.toMatchObject({
      timedOut: false,
      question: { status: 'answered', answer: 'x' },
    });
    const q2 = svc.questions.ask(task.id, { question: 'b' }, actor);
    svc.questions.cancel(q2.id);
    await expect(svc.questions.waitForAnswer(q2.id, 60_000)).resolves.toMatchObject({
      question: { status: 'cancelled' },
    });
    await expect(svc.questions.waitForAnswer('nope', 1000)).rejects.toThrow(NotFoundError);
  });

  it('waitForAnswer resolves on answer, times out with timedOut=true and unsubscribes', async () => {
    const { task, actor } = setup();
    const baseline = bus.listenerCount;
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    const pending = svc.questions.waitForAnswer(q.id, 10_000);
    expect(bus.listenerCount).toBe(baseline + 1);
    expect(sqlite.inTransaction).toBe(false);
    svc.questions.answer(q.id, { answer: 'go' });
    await expect(pending).resolves.toMatchObject({ timedOut: false, question: { status: 'answered', answer: 'go' } });
    expect(bus.listenerCount).toBe(baseline);

    const q2 = svc.questions.ask(task.id, { question: 'b' }, actor);
    vi.useFakeTimers();
    const slow = svc.questions.waitForAnswer(q2.id, 5_000);
    // Events for other questions do not resolve the wait.
    svc.questions.cancel(svc.questions.ask(task.id, { question: 'c' }, actor).id);
    vi.advanceTimersByTime(5_000);
    await expect(slow).resolves.toMatchObject({ timedOut: true, question: { id: q2.id, status: 'open' } });
    expect(bus.listenerCount).toBe(baseline);
    vi.useRealTimers();

    const ac = new AbortController();
    const aborted = svc.questions.waitForAnswer(q2.id, 60_000, ac.signal);
    ac.abort();
    await expect(aborted).resolves.toMatchObject({ timedOut: true });
    expect(bus.listenerCount).toBe(baseline);
  });

  it('waitForAnswer polls the row, so an answer written by another process (no bus event) wakes it', async () => {
    const { task, actor } = setup();
    const baseline = bus.listenerCount;
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    vi.useFakeTimers();
    try {
      const pending = svc.questions.waitForAnswer(q.id, 60_000, undefined, 1_000);
      // The other blue/green instance answers on the shared DB file: no event on this process's bus.
      sqlite.prepare("UPDATE questions SET status = 'answered', answer = 'go' WHERE id = ?").run(q.id);
      vi.advanceTimersByTime(1_000);
      await expect(pending).resolves.toMatchObject({ timedOut: false, question: { status: 'answered', answer: 'go' } });
      expect(bus.listenerCount).toBe(baseline);
      expect(vi.getTimerCount()).toBe(0); // timeout and poll cleared
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForAnswer rejects with NotFoundError when the task is deleted while waiting', async () => {
    const { task, actor } = setup();
    const baseline = bus.listenerCount;
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    const pending = svc.questions.waitForAnswer(q.id, 10_000);
    svc.tasks.delete(task.id);
    await expect(pending).rejects.toThrow(/Task not found: .* \(deleted; restore_task to undo\)/);
    expect(bus.listenerCount).toBe(baseline);
  });

  it('waitForAnswer wakes with cancelled when the task is set to done', async () => {
    const { task, actor } = setup();
    const q = svc.questions.ask(task.id, { question: 'a' }, actor);
    const pending = svc.questions.waitForAnswer(q.id, 10_000);
    svc.tasks.update(task.id, { status: 'done' });
    await expect(pending).resolves.toMatchObject({ timedOut: false, question: { status: 'cancelled' } });
  });
});

describe('messages', () => {
  const setup = () => {
    const a = register('alice');
    const b = register('bob');
    const c = register('carol');
    events.length = 0;
    return { project: a.project, alice: a.agent, bob: b.agent, carol: c.agent };
  };
  const texts = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text);

  it('pruneAgentBroadcasts deletes old agent broadcasts in every project, keeps human, direct and recent ones', () => {
    const { project, alice, bob } = setup();
    const other = register('dave', 'other-project');
    svc.messages.post({ projectId: project.id, text: 'agent broadcast', agentId: alice.id });
    svc.messages.post({ projectId: project.id, text: 'human note' });
    svc.messages.post({ projectId: project.id, text: 'direct', agentId: alice.id, toAgentId: bob.id });
    svc.messages.post({ projectId: other.project.id, text: 'other broadcast', agentId: other.agent.id });
    const dayMs = 24 * 60 * 60 * 1000;
    // nothing is old enough yet
    expect(svc.messages.pruneAgentBroadcasts(1)).toEqual({ deleted: 0 });
    expect(svc.messages.pruneAgentBroadcasts(30, Date.now() + 10 * dayMs)).toEqual({ deleted: 0 });
    expect(svc.messages.pruneAgentBroadcasts(30, Date.now() + 40 * dayMs)).toEqual({ deleted: 2 });
    const left = svc.messages.listForProject(project.id).map((m) => m.text);
    expect(left).toEqual(expect.arrayContaining(['human note', 'direct']));
    expect(left).not.toContain('agent broadcast');
    expect(svc.messages.listForProject(other.project.id)).toHaveLength(0);
  });

  it('post stores a broadcast, records message.posted (truncated text) and emits message.changed + activity.added', () => {
    const { project, alice } = setup();
    const long = 'x'.repeat(300);
    const m = svc.messages.post({ projectId: project.id, text: long, agentId: alice.id });
    expect(m).toMatchObject({
      projectId: project.id,
      fromAgentId: alice.id,
      fromName: 'alice',
      toAgentId: null,
      toName: null,
      text: long,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'message.changed', projectId: project.id },
        { type: 'activity.added', projectId: project.id },
      ]),
    );
    const act = svc.activity.listForProject(project.id, 1)[0]!;
    expect(act).toMatchObject({
      type: 'message.posted',
      agentId: alice.id,
      agentName: 'alice',
      taskId: null,
      subtaskId: null,
    });
    expect(act.payload).toMatchObject({ messageId: m.id, toAgentId: null, toName: null });
    expect(act.payload.text).toHaveLength(200);
    expect(String(act.payload.text).endsWith('…')).toBe(true);
  });

  it('post direct message denormalizes from/to names; UI post has null sender', () => {
    const { project, alice, bob } = setup();
    const direct = svc.messages.post(
      { projectId: project.id, text: 'hi bob', toAgentId: bob.id },
      { agentId: alice.id },
    );
    expect(direct).toMatchObject({ fromName: 'alice', toAgentId: bob.id, toName: 'bob' });
    const ui = svc.messages.post({ projectId: project.id, text: 'from the human' });
    expect(ui).toMatchObject({ fromAgentId: null, fromName: null });
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({ type: 'message.posted', agentId: null });
    expect(svc.messages.listForProject(project.id).map((m) => m.text)).toEqual(['from the human', 'hi bob']);
  });

  it('post rejects unknown project/agent, cross-project recipient/sender and self-message without emitting', () => {
    const { project, alice } = setup();
    const other = register('dave', 'other').agent;
    events.length = 0;
    expect(() => svc.messages.post({ projectId: 'nope', text: 'x' })).toThrow(NotFoundError);
    expect(() => svc.messages.post({ projectId: project.id, text: 'x', agentId: 'ghost' })).toThrow(NotFoundError);
    expect(() => svc.messages.post({ projectId: project.id, text: 'x', toAgentId: 'ghost' })).toThrow(NotFoundError);
    expect(() => svc.messages.post({ projectId: project.id, text: 'x', toAgentId: other.id })).toThrow(ConflictError);
    expect(() => svc.messages.post({ projectId: project.id, text: 'x', agentId: other.id })).toThrow(ConflictError);
    expect(() =>
      svc.messages.post({ projectId: project.id, text: 'x', agentId: alice.id, toAgentId: alice.id }),
    ).toThrow(/Cannot message yourself/);
    expect(events).toEqual([]);
    expect(svc.messages.listForProject(project.id)).toEqual([]);
  });

  it("read returns broadcasts and own direct messages, excludes own and others' direct messages, oldest first, and marks read", () => {
    const { project, alice, bob, carol } = setup();
    svc.messages.post({ projectId: project.id, text: 'b1', agentId: alice.id });
    svc.messages.post({ projectId: project.id, text: 'to bob', agentId: alice.id, toAgentId: bob.id });
    svc.messages.post({ projectId: project.id, text: 'to carol', agentId: alice.id, toAgentId: carol.id });
    svc.messages.post({ projectId: project.id, text: 'own', agentId: bob.id });
    svc.messages.post({ projectId: project.id, text: 'human' });
    events.length = 0;
    const r = svc.messages.read({ agentId: bob.id });
    expect(texts(r)).toEqual(['b1', 'to bob', 'human']);
    expect(r.skipped).toBe(0);
    expect(r.messages[0]).not.toHaveProperty('projectId');
    expect(r.messages[2]).toMatchObject({ fromAgentId: null, fromName: null });
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
    expect(texts(svc.messages.read({ agentId: alice.id }))).toEqual(['own', 'human']);
  });

  describe('read kind filter', () => {
    // bob's inbox, oldest first: b1 (alice broadcast), d1 (alice -> bob), b2 (carol broadcast), h1 (human broadcast)
    const fill = () => {
      const s = setup();
      const post = (text: string, agentId?: string, toAgentId?: string) =>
        svc.messages.post({ projectId: s.project.id, text, agentId, toAgentId });
      post('b1', s.alice.id);
      post('d1', s.alice.id, s.bob.id);
      post('b2', s.carol.id);
      post('h1');
      return s;
    };

    it('direct = to the agent or from a human (unread mode); older unread broadcasts count as read', () => {
      const { bob } = fill();
      expect(texts(svc.messages.read({ agentId: bob.id, kind: 'direct' }))).toEqual(['d1', 'h1']);
      expect(svc.messages.inbox(bob.id).unread).toBe(0);
    });

    it('broadcast = agent broadcasts only (unread mode)', () => {
      const { bob } = fill();
      expect(texts(svc.messages.read({ agentId: bob.id, kind: 'broadcast', limit: 5 }))).toEqual(['b1', 'b2']);
    });

    it('filters in since mode and never touches the read cursor', () => {
      const { bob } = fill();
      const since = '2000-01-01T00:00:00Z';
      expect(texts(svc.messages.read({ agentId: bob.id, since, kind: 'direct' }))).toEqual(['d1', 'h1']);
      expect(texts(svc.messages.read({ agentId: bob.id, since, kind: 'broadcast' }))).toEqual(['b1', 'b2']);
      expect(svc.messages.unreadCount(bob.id)).toBe(4);
    });

    it('a broadcast read does not mark an unread direct message read', () => {
      const { bob } = fill();
      expect(texts(svc.messages.read({ agentId: bob.id, kind: 'broadcast' }))).toEqual(['b1', 'b2']);
      // b1 (older than d1) is read, d1 / b2 / h1 are not
      expect(svc.messages.unreadCount(bob.id)).toBe(3);
      expect(svc.messages.inbox(bob.id).unreadDirect).toBe(2);
      expect(texts(svc.messages.read({ agentId: bob.id, kind: 'broadcast' }))).toEqual(['b2']);
      svc.messages.read({ agentId: bob.id, kind: 'broadcast', markRead: 'all' });
      expect(svc.messages.inbox(bob.id).unreadDirect).toBe(2);
      expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['d1', 'b2', 'h1']);
    });

    it('a broadcast read marks everything when no direct message is unread', () => {
      const { project, alice, bob } = setup();
      svc.messages.post({ projectId: project.id, text: 'b1', agentId: alice.id });
      svc.messages.read({ agentId: bob.id, kind: 'broadcast' });
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
    });

    it('rejects a cursor reused with another kind; a kind cursor pages on', () => {
      const { bob } = fill();
      const p1 = svc.messages.read({ agentId: bob.id, kind: 'broadcast', limit: 1 });
      expect(texts(p1)).toEqual(['b2']);
      expect(() => svc.messages.read({ agentId: bob.id, limit: 1, cursor: p1.nextCursor! })).toThrow(InvalidInputError);
      const p2 = svc.messages.read({ agentId: bob.id, kind: 'broadcast', limit: 1, cursor: p1.nextCursor! });
      expect(texts(p2)).toEqual(['b1']);
    });

    it('inbox reports per-kind counts and newest messages', () => {
      const { bob } = fill();
      const inbox = svc.messages.inbox(bob.id);
      expect(inbox).toMatchObject({ unread: 4, unreadDirect: 2, unreadHuman: 1 });
      expect(inbox.latest?.text).toBe('h1');
      expect(inbox.latestDirect?.text).toBe('h1');
      expect(inbox.latestBroadcast?.text).toBe('b2');
    });
  });

  it('read twice returns nothing new; a later post is unread again', () => {
    const { project, alice, bob } = setup();
    svc.messages.post({ projectId: project.id, text: 'one', agentId: alice.id });
    expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['one']);
    expect(svc.messages.read({ agentId: bob.id })).toEqual({ messages: [], skipped: 0, nextCursor: null });
    svc.messages.post({ projectId: project.id, text: 'two', agentId: alice.id });
    expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['two']);
  });

  it('read with limit returns the newest N with skipped and a nextCursor; the cursor moves only when the walk ends', () => {
    const { project, alice, bob } = setup();
    for (let i = 1; i <= 5; i++) svc.messages.post({ projectId: project.id, text: `m${i}`, agentId: alice.id });
    const r = svc.messages.read({ agentId: bob.id, limit: 2 });
    expect(texts(r)).toEqual(['m4', 'm5']);
    expect(r.skipped).toBe(3);
    expect(r.nextCursor).toEqual(expect.any(String));
    // Older unread messages are still unread until the walk reaches them.
    expect(svc.messages.unreadCount(bob.id)).toBe(5);
    const r2 = svc.messages.read({ agentId: bob.id, limit: 2, cursor: r.nextCursor! });
    expect([texts(r2), r2.skipped]).toEqual([['m2', 'm3'], 1]);
    const r3 = svc.messages.read({ agentId: bob.id, limit: 2, cursor: r2.nextCursor! });
    expect([texts(r3), r3.skipped, r3.nextCursor]).toEqual([['m1'], 0, null]);
    expect(svc.messages.unreadCount(bob.id)).toBe(0);
  });

  it('read with since returns history and does not move the cursor', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { project, alice, bob } = setup();
    svc.messages.post({ projectId: project.id, text: 'old', agentId: alice.id });
    vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
    svc.messages.post({ projectId: project.id, text: 'new', agentId: alice.id });
    const r = svc.messages.read({ agentId: bob.id, since: '2026-01-01T00:30:00Z' });
    expect(texts(r)).toEqual(['new']);
    expect(svc.messages.unreadCount(bob.id)).toBe(2);
    const all = svc.messages.read({ agentId: bob.id, since: '2025-12-31T23:00:00Z', limit: 1 });
    expect(texts(all)).toEqual(['new']);
    expect(all.skipped).toBe(1);
  });

  it('cursor never moves backwards (interleaved reads on one agent)', () => {
    const { project, alice, bob } = setup();
    const cursor = () =>
      (sqlite.prepare('SELECT last_read_seq FROM message_cursors WHERE agent_id = ?').pluck().get(bob.id) as number) ??
      0;
    const seen: number[] = [];
    for (const t of ['a', 'b', 'c']) svc.messages.post({ projectId: project.id, text: t, agentId: alice.id });
    // Walk the unread messages one page at a time; the cursor moves when the last page is read.
    let next: string | null | undefined;
    do next = svc.messages.read({ agentId: bob.id, limit: 1, ...(next ? { cursor: next } : {}) }).nextCursor;
    while (next);
    seen.push(cursor());
    // History reads (any since) never touch the cursor.
    expect(texts(svc.messages.read({ agentId: bob.id, since: '2000-01-01T00:00:00Z' }))).toEqual(['a', 'b', 'c']);
    seen.push(cursor());
    svc.messages.post({ projectId: project.id, text: 'd', agentId: alice.id });
    expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['d']);
    seen.push(cursor());
    expect(svc.messages.read({ agentId: bob.id })).toEqual({ messages: [], skipped: 0, nextCursor: null });
    seen.push(cursor());
    expect(seen).toEqual([...seen].sort((x, y) => x - y));
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[2]).toBeGreaterThan(seen[1]!);
    // A cursor already ahead (moved by another session sharing the agent row) is kept by MAX().
    sqlite.prepare('UPDATE message_cursors SET last_read_seq = ? WHERE agent_id = ?').run(seen[3]! + 100, bob.id);
    svc.messages.read({ agentId: bob.id });
    expect(cursor()).toBe(seen[3]! + 100);
  });

  it('inbox and unreadCount match read without marking', () => {
    const { project, alice, bob } = setup();
    expect(svc.messages.inbox(bob.id)).toEqual({
      unread: 0,
      latest: null,
      unreadDirect: 0,
      unreadHuman: 0,
      latestDirect: null,
      latestBroadcast: null,
    });
    svc.messages.post({ projectId: project.id, text: 'first', agentId: alice.id });
    const last = svc.messages.post({ projectId: project.id, text: 'second', agentId: alice.id, toAgentId: bob.id });
    expect(svc.messages.inbox(bob.id)).toMatchObject({ unread: 2, latest: last, unreadDirect: 1, latestDirect: last });
    expect(svc.messages.unreadCount(bob.id)).toBe(2);
    expect(svc.messages.read({ agentId: bob.id }).messages).toHaveLength(2);
    expect(svc.messages.inbox(bob.id)).toEqual({
      unread: 0,
      latest: null,
      unreadDirect: 0,
      unreadHuman: 0,
      latestDirect: null,
      latestBroadcast: null,
    });
    expect(() => svc.messages.inbox('ghost')).toThrow(NotFoundError);
    expect(() => svc.messages.read({ agentId: 'ghost' })).toThrow(NotFoundError);
    expect(() => svc.messages.listForProject('nope')).toThrow(NotFoundError);
  });

  it('retention drops messages beyond maxPerProject and older than maxAgeDays, only in the posting project; seq is not reused', () => {
    const { project, alice } = setup();
    const other = register('dave', 'other');
    const insert = sqlite.prepare('INSERT INTO messages (id, project_id, text, created_at) VALUES (?, ?, ?, ?)');
    const old = new Date(Date.now() - 15 * 24 * 3600_000).toISOString();
    const recent = new Date().toISOString();
    sqlite.transaction(() => {
      insert.run('old-1', project.id, 'old', old);
      insert.run('old-other', other.project.id, 'old other', old);
      for (let i = 0; i < 1005; i++) insert.run(`r${i}`, project.id, `r${i}`, recent);
    })();
    const maxSeq = () => sqlite.prepare('SELECT MAX(seq) FROM messages').pluck().get() as number;
    const seqBefore = maxSeq();
    const posted = svc.messages.post({ projectId: project.id, text: 'newest', agentId: alice.id });
    const count = (pid: string) =>
      sqlite.prepare('SELECT COUNT(*) FROM messages WHERE project_id = ?').pluck().get(pid);
    expect(count(project.id)).toBe(1000);
    expect(count(other.project.id)).toBe(1);
    const ids = sqlite.prepare('SELECT id FROM messages WHERE project_id = ?').pluck().all(project.id);
    expect(ids).toContain(posted.id);
    expect(ids).not.toContain('old-1');
    expect(ids).not.toContain('r5'); // r0..r5 are the oldest beyond the newest 1000
    expect(ids).toContain('r6');
    sqlite.prepare('DELETE FROM messages').run();
    svc.messages.post({ projectId: project.id, text: 'after', agentId: alice.id });
    expect(maxSeq()).toBeGreaterThan(seqBefore + 1);
  });

  it('register returns unreadMessages and liveAgents (excludes self and stale agents)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    register('stale-sam');
    vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
    const { project, alice } = setup();
    svc.messages.post({ projectId: project.id, text: 'hello', agentId: alice.id });
    const carol = register('carol');
    expect(carol.unreadMessages).toBe(1);
    expect(carol.liveAgents.map((a) => a.name).sort()).toEqual(['alice', 'bob']);
    expect(Object.keys(carol.liveAgents[0]!).sort()).toEqual(['id', 'name']);
    expect(register('alice').unreadMessages).toBe(0);
  });

  describe('inbox backlog for new agents', () => {
    const ageMessages = (minutes: number) =>
      sqlite.prepare('UPDATE messages SET created_at = ?').run(new Date(Date.now() - minutes * 60_000).toISOString());

    it('a new agent sees only messages within the backlog window as unread', () => {
      const { project, alice } = setup();
      svc.messages.post({ projectId: project.id, text: 'old', agentId: alice.id });
      ageMessages(120);
      svc.messages.post({ projectId: project.id, text: 'recent', agentId: alice.id });
      expect(register('dave').unreadMessages).toBe(1);
    });

    it('re-registering does not move the read cursor', () => {
      const { project, alice } = setup();
      svc.messages.post({ projectId: project.id, text: 'm1', agentId: alice.id });
      const bob = register('bob'); // existing agent from setup
      expect(bob.unreadMessages).toBe(1);
      ageMessages(600);
      expect(register('bob').unreadMessages).toBe(1);
    });

    it('window 0 marks every existing message read; a custom window is honoured', () => {
      const zero = openDb(':memory:');
      const zsvc = createServices(zero.db, new EventBus(), { inboxBacklogMinutes: 0 });
      const a = zsvc.agents.register({ name: 'a', project: 'p' });
      zsvc.messages.post({ projectId: a.project.id, text: 'x', agentId: a.agent.id });
      expect(zsvc.agents.register({ name: 'b', project: 'p' }).unreadMessages).toBe(0);
      zero.sqlite.close();
    });

    it('inboxBacklogMinutes parses the env value', () => {
      expect(inboxBacklogMinutes(undefined)).toBe(60);
      expect(inboxBacklogMinutes('')).toBe(60);
      expect(inboxBacklogMinutes('15')).toBe(15);
      expect(inboxBacklogMinutes('0')).toBe(0);
      expect(inboxBacklogMinutes('-1')).toBe(60);
      expect(inboxBacklogMinutes('abc')).toBe(60);
    });
  });

  describe('read paging with nextCursor', () => {
    const postMany = (projectId: string, from: string, n: number, prefix = 'm') => {
      for (let i = 1; i <= n; i++) svc.messages.post({ projectId, text: `${prefix}${i}`, agentId: from });
    };
    const order = (n: number, prefix = 'm') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

    it('walks 250 unread messages in pages of 100 without loss; read cursor moves only on the last page', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 250);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 100 });
      expect([p1.messages.length, p1.skipped]).toEqual([100, 150]);
      expect(p1.nextCursor).not.toBeNull();
      expect(svc.messages.unreadCount(bob.id)).toBe(250);
      const p2 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p1.nextCursor! });
      expect([p2.messages.length, p2.skipped]).toEqual([100, 50]);
      expect(p2.nextCursor).not.toBeNull();
      expect(svc.messages.unreadCount(bob.id)).toBe(250);
      const p3 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p2.nextCursor! });
      expect([p3.messages.length, p3.skipped, p3.nextCursor]).toEqual([50, 0, null]);
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
      const all = [...texts(p3), ...texts(p2), ...texts(p1)];
      expect(all).toEqual(order(250));
      expect(new Set(all).size).toBe(250);
      expect(svc.messages.read({ agentId: bob.id }).messages).toEqual([]);
    });

    it('an abandoned walk marks nothing read: the next plain read returns the same newest page', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 250);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 100 });
      expect(p1.nextCursor).not.toBeNull();
      const again = svc.messages.read({ agentId: bob.id, limit: 100 });
      expect(texts(again)).toEqual(texts(p1));
      expect(again.skipped).toBe(150);
      expect(svc.messages.unreadCount(bob.id)).toBe(250);
    });

    it('a message posted mid-walk is not in the walk and stays unread afterwards', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 250);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 100 });
      svc.messages.post({ projectId: project.id, text: 'late', agentId: alice.id });
      const p2 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p1.nextCursor! });
      const p3 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p2.nextCursor! });
      expect(p3.nextCursor).toBeNull();
      const walked = [...texts(p3), ...texts(p2), ...texts(p1)];
      expect(walked).toEqual(order(250));
      expect(walked).not.toContain('late');
      expect(svc.messages.unreadCount(bob.id)).toBe(1);
      expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['late']);
    });

    it('since mode pages through 250 messages without moving the read cursor', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 250);
      const since = '2000-01-01T00:00:00Z';
      const p1 = svc.messages.read({ agentId: bob.id, since, limit: 100 });
      expect([p1.messages.length, p1.skipped]).toEqual([100, 150]);
      const p2 = svc.messages.read({ agentId: bob.id, since, limit: 100, cursor: p1.nextCursor! });
      expect([p2.messages.length, p2.skipped]).toEqual([100, 50]);
      const p3 = svc.messages.read({ agentId: bob.id, since, limit: 100, cursor: p2.nextCursor! });
      expect([p3.messages.length, p3.skipped, p3.nextCursor]).toEqual([50, 0, null]);
      expect([...texts(p3), ...texts(p2), ...texts(p1)]).toEqual(order(250));
      expect(svc.messages.unreadCount(bob.id)).toBe(250);
    });

    it('rejects a malformed cursor and a cursor of the other mode', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 5);
      expect(() => svc.messages.read({ agentId: bob.id, cursor: 'garbage' })).toThrow(InvalidInputError);
      const unreadCursor = svc.messages.read({ agentId: bob.id, limit: 2 }).nextCursor!;
      const sinceCursor = svc.messages.read({ agentId: bob.id, since: '2000-01-01T00:00:00Z', limit: 2 }).nextCursor!;
      expect(unreadCursor).toBeTruthy();
      expect(() => svc.messages.read({ agentId: bob.id, since: '2000-01-01T00:00:00Z', cursor: unreadCursor })).toThrow(
        InvalidInputError,
      );
      expect(() => svc.messages.read({ agentId: bob.id, cursor: sinceCursor })).toThrow(InvalidInputError);
    });

    it("markRead 'page' marks the whole backlog read on the first page and still pages through the older ones", () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 250);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 100, markRead: 'page' });
      expect([p1.messages.length, p1.skipped]).toEqual([100, 150]);
      expect(p1.nextCursor).not.toBeNull();
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
      expect(p1.nextCursor!.length).toBeLessThanOrEqual(READ_MESSAGES_CURSOR_MAX);
      const p2 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p1.nextCursor!, markRead: 'page' });
      expect([p2.messages.length, p2.skipped]).toEqual([100, 50]);
      const p3 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p2.nextCursor!, markRead: 'page' });
      expect([p3.messages.length, p3.skipped, p3.nextCursor]).toEqual([50, 0, null]);
      expect([...texts(p3), ...texts(p2), ...texts(p1)]).toEqual(order(250));
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
    });

    it("a walk started with markRead 'page' keeps paging when later pages omit markRead", () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 30);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 10, markRead: 'page' });
      const p2 = svc.messages.read({ agentId: bob.id, limit: 10, cursor: p1.nextCursor! });
      const p3 = svc.messages.read({ agentId: bob.id, limit: 10, cursor: p2.nextCursor! });
      expect([...texts(p3), ...texts(p2), ...texts(p1)]).toEqual(order(30));
      expect(p3.nextCursor).toBeNull();
    });

    it("markRead 'page': an abandoned walk leaves nothing unread", () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 20);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 5, markRead: 'page' });
      expect(p1.skipped).toBe(15);
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
      expect(svc.messages.read({ agentId: bob.id })).toEqual({ messages: [], skipped: 0, nextCursor: null });
    });

    it("markRead 'all' returns no nextCursor, counts the older ones in skipped and leaves nothing unread", () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 20);
      const r = svc.messages.read({ agentId: bob.id, limit: 5, markRead: 'all' });
      expect(texts(r)).toEqual(order(20).slice(15));
      expect([r.skipped, r.nextCursor]).toEqual([15, null]);
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
    });

    it.each(['page', 'all'] as const)("markRead '%s': a message posted mid-walk stays unread", (markRead) => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 20);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 5, markRead });
      svc.messages.post({ projectId: project.id, text: 'late', agentId: alice.id });
      if (p1.nextCursor) {
        const p2 = svc.messages.read({ agentId: bob.id, limit: 100, cursor: p1.nextCursor, markRead });
        expect(texts(p2)).toEqual(order(20).slice(0, 15));
      }
      expect(svc.messages.unreadCount(bob.id)).toBe(1);
      expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['late']);
    });

    it('markRead with since is rejected', () => {
      const { alice } = setup();
      expect(() => svc.messages.read({ agentId: alice.id, since: '2000-01-01T00:00:00Z', markRead: 'page' })).toThrow(
        /markRead applies to unread messages only/,
      );
    });

    it('an old-style unread cursor without f still works', () => {
      const { project, alice, bob } = setup();
      postMany(project.id, alice.id, 10);
      const p1 = svc.messages.read({ agentId: bob.id, limit: 4 });
      const decoded = JSON.parse(Buffer.from(p1.nextCursor!, 'base64url').toString('utf8'));
      expect(decoded).not.toHaveProperty('f');
      const old = Buffer.from(JSON.stringify({ m: 'u', b: decoded.b, t: decoded.t }), 'utf8').toString('base64url');
      const p2 = svc.messages.read({ agentId: bob.id, limit: 10, cursor: old });
      expect(texts(p2)).toEqual(order(10).slice(0, 6));
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
    });
  });

  describe('markRead', () => {
    it('without upTo marks everything visible read; returns marked and unread', () => {
      const { project, alice, bob } = setup();
      svc.messages.post({ projectId: project.id, text: 'a', agentId: alice.id });
      svc.messages.post({ projectId: project.id, text: 'b', agentId: alice.id });
      svc.messages.post({ projectId: project.id, text: 'own', agentId: bob.id });
      events.length = 0;
      expect(svc.messages.markRead({ agentId: bob.id })).toEqual({ marked: 2, unread: 0 });
      expect(events).toEqual([]);
      expect(svc.messages.markRead({ agentId: bob.id })).toEqual({ marked: 0, unread: 0 });
    });

    it('with upTo marks up to that message; the rest stays unread', () => {
      const { project, alice, bob } = setup();
      const ids = ['a', 'b', 'c', 'd'].map(
        (t) => svc.messages.post({ projectId: project.id, text: t, agentId: alice.id }).id,
      );
      expect(svc.messages.markRead({ agentId: bob.id, upTo: ids[1]! })).toEqual({ marked: 2, unread: 2 });
      expect(texts(svc.messages.read({ agentId: bob.id }))).toEqual(['c', 'd']);
    });

    it('never moves backwards', () => {
      const { project, alice, bob } = setup();
      const ids = ['a', 'b', 'c'].map(
        (t) => svc.messages.post({ projectId: project.id, text: t, agentId: alice.id }).id,
      );
      expect(svc.messages.markRead({ agentId: bob.id, upTo: ids[2]! })).toEqual({ marked: 3, unread: 0 });
      expect(svc.messages.markRead({ agentId: bob.id, upTo: ids[0]! })).toEqual({ marked: 0, unread: 0 });
      expect(svc.messages.unreadCount(bob.id)).toBe(0);
    });

    it('rejects an unknown, invisible or other-project upTo and unknown agents', () => {
      const { project, alice, bob, carol } = setup();
      const direct = svc.messages.post({
        projectId: project.id,
        text: 'to carol',
        agentId: alice.id,
        toAgentId: carol.id,
      });
      const other = register('dave', 'other');
      const foreign = svc.messages.post({ projectId: other.project.id, text: 'x', agentId: other.agent.id });
      expect(() => svc.messages.markRead({ agentId: bob.id, upTo: 'nope' })).toThrow(NotFoundError);
      expect(() => svc.messages.markRead({ agentId: bob.id, upTo: direct.id })).toThrow(NotFoundError);
      expect(() => svc.messages.markRead({ agentId: bob.id, upTo: foreign.id })).toThrow(NotFoundError);
      expect(() => svc.messages.markRead({ agentId: 'ghost' })).toThrow(NotFoundError);
    });
  });
});

describe('tasks.summary', () => {
  const setup = () => {
    const { agent, project } = register();
    const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s1'] });
    events.length = 0;
    return { agent, project, task, actor: { agentId: agent.id } };
  };
  const handoff = (changed: string, files: string[] = [], remaining = '') => ({ changed, files, remaining });
  const types = (taskId: string) =>
    svc.activity
      .listForTask(taskId, 50)
      .map((a) => a.type)
      .reverse();

  it('stores summary with author and timestamp and records task.handoff', () => {
    const { agent, task, actor } = setup();
    const d = svc.tasks.update(task.id, { summary: handoff('Did it', ['a.ts'], 'tests') }, actor);
    expect(d.summary).toMatchObject({
      changed: 'Did it',
      files: ['a.ts'],
      remaining: 'tests',
      agentId: agent.id,
      agentName: 'alice',
    });
    expect(Date.parse(d.summary!.createdAt)).not.toBeNaN();
    expect(d.activity[0]).toMatchObject({
      type: 'task.handoff',
      agentId: agent.id,
      payload: { changed: 'Did it', files: ['a.ts'], remaining: 'tests' },
    });
    expect(svc.tasks.get(task.id)!.summary).toEqual(d.summary);
    expect(events).toContainEqual({ type: 'task.changed', projectId: task.projectId, taskId: task.id, status: 'todo' });
  });

  it('normalises files (trim, dedupe) and rejects invalid input (empty changed, >50 files, >2000 chars)', () => {
    const { task, actor } = setup();
    const parsed = UpdateTaskInput.parse({ summary: { changed: '  x  ', files: [' a.ts', 'b.ts', 'a.ts '] } });
    const d = svc.tasks.update(task.id, parsed, actor);
    expect(d.summary).toMatchObject({ changed: 'x', files: ['a.ts', 'b.ts'], remaining: '' });
    expect(UpdateTaskInput.safeParse({ summary: { changed: '  ' } }).success).toBe(false);
    const tooMany = Array.from({ length: 51 }, (_, i) => `f${i}`);
    expect(UpdateTaskInput.safeParse({ summary: { changed: 'x', files: tooMany } }).success).toBe(false);
    expect(UpdateTaskInput.safeParse({ summary: { changed: 'x'.repeat(2001) } }).success).toBe(false);
    expect(UpdateTaskInput.safeParse({ summary: { changed: 'x', remaining: 'y'.repeat(2001) } }).success).toBe(false);
  });

  it('identical summary is a no-op (no activity, no events)', () => {
    const { task, actor } = setup();
    const first = svc.tasks.update(task.id, { summary: handoff('x', ['a']) }, actor);
    events.length = 0;
    const n = svc.activity.listForTask(task.id, 50).length;
    const again = svc.tasks.update(task.id, { summary: handoff('x', ['a']) }, actor);
    expect(again.summary).toEqual(first.summary);
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(n);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
  });

  it('retro round-trips: trimmed, omitted when empty, a changed retro is a new handoff', () => {
    const { task, actor } = setup();
    const put = (retro: unknown) =>
      svc.tasks.update(task.id, UpdateTaskInput.parse({ summary: { changed: 'x', files: ['a'], retro } }), actor);
    const first = put({ friction: ['  flaky test '], notes: ' slow ' });
    expect(first.summary?.retro).toEqual({ friction: ['flaky test'], notes: 'slow' });
    expect(svc.tasks.get(task.id)!.summary?.retro).toEqual({ friction: ['flaky test'], notes: 'slow' });
    expect(svc.activity.listForTask(task.id, 50).find((a) => a.type === 'task.handoff')?.payload).toMatchObject({
      retro: { friction: ['flaky test'], notes: 'slow' },
    });
    // same retro: no-op
    const n = svc.activity.listForTask(task.id, 50).length;
    put({ friction: ['flaky test'], notes: 'slow' });
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(n);
    // changed retro: new handoff
    put({ friction: ['flaky test', 'unclear brief'] });
    expect(svc.tasks.get(task.id)!.summary?.retro).toEqual({ friction: ['flaky test', 'unclear brief'] });
    expect(svc.activity.listForTask(task.id, 50).length).toBeGreaterThan(n);
    // empty retro: omitted (and differs from the stored one, so it is a new handoff)
    put({ friction: [], notes: '  ' });
    expect(svc.tasks.get(task.id)!.summary).not.toHaveProperty('retro');
  });

  it('summary null clears it and records task.updated {changed: [summary]}', () => {
    const { task, actor } = setup();
    svc.tasks.update(task.id, { summary: handoff('x') }, actor);
    const d = svc.tasks.update(task.id, { summary: null }, actor);
    expect(d.summary).toBeNull();
    expect(d.activity[0]).toMatchObject({ type: 'task.updated', payload: { changed: ['summary'] } });
    const n = svc.activity.listForTask(task.id, 50).length;
    svc.tasks.update(task.id, { summary: null }, actor); // already empty: no-op
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(n);
  });

  it('status + summary in one call: status_changed then task.handoff, single task.changed', () => {
    const { task, actor } = setup();
    svc.tasks.update(task.id, { status: 'done', title: 'T2', summary: handoff('x') }, actor);
    expect(types(task.id).slice(-3)).toEqual(['task.status_changed', 'task.handoff', 'task.updated']);
    expect(events.filter((e) => e.type === 'task.changed' && e.taskId === task.id)).toHaveLength(1);
  });

  it('done without summary is allowed; reopen keeps the summary', () => {
    const { project, task, actor } = setup();
    const bare = svc.tasks.create({ projectId: project.id, title: 'bare' });
    expect(svc.tasks.update(bare.id, { status: 'done' }, actor).summary).toBeNull();
    const d = svc.tasks.update(task.id, { status: 'done', summary: handoff('x') }, actor);
    const reopened = svc.tasks.update(task.id, { status: 'in_progress' }, actor);
    expect(reopened.summary).toEqual(d.summary);
  });

  it('UI write (no actor) stores agentId/agentName null', () => {
    const { task } = setup();
    const d = svc.tasks.update(task.id, { summary: handoff('by hand') });
    expect(d.summary).toMatchObject({ agentId: null, agentName: null });
  });

  it('list / tasksInProject / register results carry no summary', () => {
    const { project, task, actor } = setup();
    svc.tasks.update(task.id, { summary: handoff('x') }, actor);
    expect(svc.tasks.list(project.id)[0]).not.toHaveProperty('summary');
    expect(register('bob').claimableTasks[0]).not.toHaveProperty('summary');
  });

  it('corrupt stored JSON reads as null and is skipped by recentHandoffs', () => {
    const { project, task } = setup();
    sqlite.prepare('UPDATE tasks SET summary = ? WHERE id = ?').run('{not json', task.id);
    expect(svc.tasks.get(task.id)!.summary).toBeNull();
    expect(svc.tasks.recentHandoffs(project.id, 5)).toEqual([]);
  });

  it('recentHandoffs: newest first, limit, truncation to 300, skips deleted tasks', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { project, task, actor } = setup();
    const t2 = svc.tasks.create({ projectId: project.id, title: 'T2' });
    const t3 = svc.tasks.create({ projectId: project.id, title: 'T3' });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    svc.tasks.update(t3.id, { summary: handoff('third first') }, actor);
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    svc.tasks.update(task.id, { summary: handoff('c'.repeat(400), [], 'r'.repeat(400)) }, actor);
    vi.setSystemTime(new Date('2026-01-01T00:02:00Z'));
    svc.tasks.update(t2.id, { summary: handoff('newest') }, actor);
    const all = svc.tasks.recentHandoffs(project.id, 5);
    expect(all.map((h) => h.taskId)).toEqual([t2.id, task.id, t3.id]);
    expect(all[0]).toEqual({
      taskId: t2.id,
      title: 'T2',
      status: 'todo',
      agentName: 'alice',
      userName: null,
      createdAt: '2026-01-01T00:02:00.000Z',
      changed: 'newest',
      remaining: '',
    });
    expect(all[1]!.changed).toHaveLength(300);
    expect(all[1]!.changed.endsWith('…')).toBe(true);
    expect(all[1]!.remaining).toHaveLength(300);
    expect(svc.tasks.recentHandoffs(project.id, 1).map((h) => h.taskId)).toEqual([t2.id]);
    svc.tasks.delete(t2.id);
    expect(svc.tasks.recentHandoffs(project.id, 5).map((h) => h.taskId)).toEqual([task.id, t3.id]);
    expect(() => svc.tasks.recentHandoffs('nope', 5)).toThrow(NotFoundError);
  });

  it('register returns recentHandoffs (max 3)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { project, actor } = setup();
    expect(register('bob').recentHandoffs).toEqual([]);
    ['a', 'b', 'c', 'd'].forEach((title, i) => {
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, i)));
      const t = svc.tasks.create({ projectId: project.id, title });
      svc.tasks.update(t.id, { status: 'done', summary: handoff(`did ${title}`) }, actor);
    });
    const { recentHandoffs } = register('bob');
    expect(recentHandoffs.map((h) => h.changed)).toEqual(['did d', 'did c', 'did b']);
  });

  it('dependencyHandoffs returns the handoffs of blockedBy tasks that have one, in blockedBy order', () => {
    const { project, task, actor } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'other' });
    const plain = svc.tasks.create({ projectId: project.id, title: 'plain' });
    svc.tasks.update(task.id, { status: 'done', summary: handoff('dep A', [], 'check X') }, actor);
    svc.tasks.update(other.id, { status: 'done', summary: handoff('dep B') }, actor);
    const next = svc.tasks.create({ projectId: project.id, title: 'next', blockedBy: [other.id, plain.id, task.id] });
    expect(svc.tasks.dependencyHandoffs(next.id).map((h) => [h.taskId, h.changed, h.remaining])).toEqual([
      [other.id, 'dep B', ''],
      [task.id, 'dep A', 'check X'],
    ]);
    expect(svc.tasks.dependencyHandoffs(next.id, 1)).toHaveLength(1);
  });
});

describe('links', () => {
  const setup = (rootPath?: string) => {
    const { agent, project } = svc.agents.register({
      name: 'alice',
      project: 'demo',
      ...(rootPath ? { rootPath } : {}),
    });
    const task = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s1', 's2'] });
    events.length = 0;
    return { agent, project, task, sub: task.subtasks[0]!, actor: { agentId: agent.id } };
  };
  const linkActivity = (taskId: string) =>
    svc.activity.listForTask(taskId, 50).filter((a) => a.type === 'links.changed');

  it('add appends de-duplicated files and commits to a task and records links.changed', () => {
    const { agent, task, actor } = setup();
    const r = svc.tasks.addLinks(task.id, { files: ['a.ts', 'b.ts', 'a.ts'], commits: ['abc1234'] }, actor);
    expect(r).toEqual({
      taskId: task.id,
      subtaskId: null,
      files: ['a.ts', 'b.ts'],
      commits: ['abc1234'],
      prs: [],
      added: { files: ['a.ts', 'b.ts'], commits: ['abc1234'] },
    });
    const again = svc.tasks.addLinks(task.id, { files: ['b.ts', 'c.ts'] }, actor);
    expect(again.files).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(again.added).toEqual({ files: ['c.ts'], commits: [] });
    const d = svc.tasks.get(task.id)!;
    expect(d).toMatchObject({ files: ['a.ts', 'b.ts', 'c.ts'], commits: ['abc1234'], status: 'todo' });
    expect(linkActivity(task.id)[0]).toMatchObject({
      agentId: agent.id,
      subtaskId: null,
      payload: { subtaskId: null, added: { files: ['c.ts'], commits: [] }, removed: { files: [], commits: [] } },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: task.projectId, taskId: task.id, status: 'todo' });
  });

  it('add on a subtask updates the subtask, bumps the task and emits subtask.changed + task.changed', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { task, sub, actor } = setup();
    vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
    const r = svc.tasks.addLinks(task.id, { subtaskId: sub.id, files: ['x.ts'], commits: ['DEADBEEF'] }, actor);
    expect(r).toMatchObject({ subtaskId: sub.id, files: ['x.ts'], commits: ['deadbeef'] });
    const d = svc.tasks.get(task.id)!;
    expect(d.files).toEqual([]);
    expect(d.subtasks.find((s) => s.id === sub.id)).toMatchObject({
      files: ['x.ts'],
      commits: ['deadbeef'],
      status: 'todo',
    });
    expect(d.updatedAt).toBe('2026-01-01T01:00:00.000Z');
    expect(d.status).toBe('todo');
    expect(linkActivity(task.id)[0]).toMatchObject({ subtaskId: sub.id, payload: { subtaskId: sub.id } });
    expect(events).toContainEqual({
      type: 'subtask.changed',
      projectId: task.projectId,
      taskId: task.id,
      subtaskId: sub.id,
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: task.projectId, taskId: task.id, status: 'todo' });
  });

  it('normalises paths: backslashes, ./ prefix, absolute paths under rootPath become relative (case-insensitive drive)', () => {
    const { task } = setup('C:\\Users\\me\\repo\\');
    const r = svc.tasks.addLinks(task.id, {
      files: ['.\\src\\a.ts', 'c:/users/ME/repo/src/b.ts', 'C:\\Users\\me\\repo\\docs\\', 'src//c.ts', './src/a.ts'],
    });
    expect(r.files).toEqual(['src/a.ts', 'src/b.ts', 'docs', 'src/c.ts']);
  });

  it('keeps absolute paths outside rootPath and when rootPath is null', () => {
    const { task } = setup('/home/me/repo');
    expect(
      svc.tasks.addLinks(task.id, { files: ['/home/me/other/x.ts', '/home/me/repo/y.ts', '/HOME/me/repo/z.ts'] }).files,
    ).toEqual(['/home/me/other/x.ts', 'y.ts', '/HOME/me/repo/z.ts']);
    const p2 = svc.projects.create({ name: 'noroot' });
    const t2 = svc.tasks.create({ projectId: p2.id, title: 't' });
    expect(svc.tasks.addLinks(t2.id, { files: ['/abs/a.ts', 'C:\\x\\y.ts'] }).files).toEqual([
      '/abs/a.ts',
      'C:/x/y.ts',
    ]);
  });

  it('lowercases commits and keeps the longer of prefix-matching SHAs', () => {
    const { task } = setup();
    const full = 'ABCDEF0123456789abcdef0123456789abcdef01';
    expect(svc.tasks.addLinks(task.id, { commits: ['abcdef0'] }).commits).toEqual(['abcdef0']);
    const r = svc.tasks.addLinks(task.id, { commits: [full, '1234567'] });
    expect(r.commits).toEqual([full.toLowerCase(), '1234567']);
    expect(r.added.commits).toEqual([full.toLowerCase(), '1234567']);
    const short = svc.tasks.addLinks(task.id, { commits: ['ABCDEF01'] });
    expect(short.commits).toEqual([full.toLowerCase(), '1234567']);
    expect(short.added.commits).toEqual([]);
  });

  it('a no-op add (all duplicates) records no activity and emits no events', () => {
    const { task, actor } = setup();
    svc.tasks.addLinks(task.id, { files: ['a.ts'], commits: ['abc1234'] }, actor);
    events.length = 0;
    const n = svc.activity.listForTask(task.id, 50).length;
    const r = svc.tasks.addLinks(task.id, { files: ['./a.ts'], commits: ['ABC1234'] }, actor);
    expect(r.added).toEqual({ files: [], commits: [] });
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(n);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
  });

  it('throws NotFoundError for an unknown task and for a subtask of another task', () => {
    const { project, sub } = setup();
    const other = svc.tasks.create({ projectId: project.id, title: 'other' });
    expect(() => svc.tasks.addLinks('nope', { files: ['a'] })).toThrow(NotFoundError);
    expect(() => svc.tasks.addLinks(other.id, { subtaskId: sub.id, files: ['a'] })).toThrow(NotFoundError);
  });

  it('throws ConflictError when the per-entity cap is exceeded, without writing', () => {
    const { task } = setup();
    const batch = (from: number) => Array.from({ length: 100 }, (_, i) => `f${from + i}.ts`);
    svc.tasks.addLinks(task.id, { files: batch(0) });
    svc.tasks.addLinks(task.id, { files: batch(100) });
    expect(() => svc.tasks.addLinks(task.id, { files: ['one-more.ts'] })).toThrow(ConflictError);
    expect(svc.tasks.get(task.id)!.files).toHaveLength(200);
    const shas = (from: number) => Array.from({ length: 50 }, (_, i) => (from + i).toString(16).padStart(7, '0'));
    svc.tasks.addLinks(task.id, { commits: shas(0) });
    svc.tasks.addLinks(task.id, { commits: shas(50) });
    expect(() => svc.tasks.addLinks(task.id, { commits: ['fffffff'] })).toThrow(/Too many commits/);
    expect(svc.tasks.get(task.id)!.commits).toHaveLength(100);
  });

  it('tasks.update with files/commits replaces the lists and records links.changed added/removed (not task.updated)', () => {
    const { task, actor } = setup('/repo');
    svc.tasks.addLinks(task.id, { files: ['a.ts', 'b.ts'], commits: ['abc1234'] }, actor);
    const d = svc.tasks.update(task.id, { files: ['b.ts', '/repo/c.ts'], commits: [] }, actor);
    expect(d).toMatchObject({ files: ['b.ts', 'c.ts'], commits: [] });
    expect(linkActivity(task.id)[0]!.payload).toEqual({
      subtaskId: null,
      added: { files: ['c.ts'], commits: [] },
      removed: { files: ['a.ts'], commits: ['abc1234'] },
      // Time-travel undo data: the replaced lists (CONTRACT "Time travel").
      before: { files: ['a.ts', 'b.ts'], commits: ['abc1234'] },
    });
    expect(svc.activity.listForTask(task.id, 50).some((a) => a.type === 'task.updated')).toBe(false);
    events.length = 0;
    const n = svc.activity.listForTask(task.id, 50).length;
    svc.tasks.update(task.id, { files: ['c.ts', 'b.ts'] }, actor);
    expect(svc.activity.listForTask(task.id, 50)).toHaveLength(n);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
  });

  it('a new handoff merges its files into the task links (one source of truth), up to the cap', () => {
    const { task, actor } = setup('/repo');
    svc.tasks.addLinks(task.id, { files: ['a.ts'] }, actor);
    const d = svc.tasks.update(
      task.id,
      { status: 'done', summary: { changed: 'x', files: ['/repo/a.ts', 'b.ts'], remaining: '' } },
      actor,
    );
    expect(d.files).toEqual(['a.ts', 'b.ts']);
    expect(d.summary!.files).toEqual(['/repo/a.ts', 'b.ts']);
    const types = svc.activity
      .listForTask(task.id, 50)
      .map((a) => a.type)
      .reverse();
    expect(types.slice(-3)).toEqual(['task.status_changed', 'links.changed', 'task.handoff']);
    // Full list: handoff files beyond the cap are dropped instead of failing the handoff.
    svc.tasks.update(task.id, { files: Array.from({ length: 200 }, (_, i) => `f${i}`) }, actor);
    const full = svc.tasks.update(task.id, { summary: { changed: 'y', files: ['extra.ts'], remaining: '' } }, actor);
    expect(full.files).toHaveLength(200);
    expect(full.files).not.toContain('extra.ts');
    expect(full.summary!.changed).toBe('y');
  });

  it('subtasks.update with commits replaces the lists and does not promote a todo parent', () => {
    const { task, sub, actor } = setup();
    svc.tasks.addLinks(task.id, { subtaskId: sub.id, commits: ['abc1234', 'def5678'] }, actor);
    events.length = 0;
    const updated = svc.subtasks.update(sub.id, { commits: ['def5678'] }, actor);
    expect(updated).toMatchObject({ commits: ['def5678'], files: [], status: 'todo' });
    expect(svc.tasks.get(task.id)!.status).toBe('todo');
    expect(linkActivity(task.id)[0]!.payload).toEqual({
      subtaskId: sub.id,
      added: { files: [], commits: [] },
      removed: { files: [], commits: ['abc1234'] },
      before: { files: [], commits: ['abc1234', 'def5678'] },
    });
    expect(events).toContainEqual({
      type: 'subtask.changed',
      projectId: task.projectId,
      taskId: task.id,
      subtaskId: sub.id,
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: task.projectId, taskId: task.id, status: 'todo' });
  });

  it('list results (tasks.list, register claimableTasks) omit files and commits', () => {
    const { project, task, actor } = setup();
    svc.tasks.addLinks(task.id, { files: ['a.ts'], commits: ['abc1234'] }, actor);
    const [listed] = svc.tasks.list(project.id);
    expect(listed).not.toHaveProperty('files');
    expect(listed).not.toHaveProperty('commits');
    const { claimableTasks } = register('bob');
    expect(claimableTasks[0]).not.toHaveProperty('files');
  });

  it('add appends PR URLs to the task (normalised: trailing slash, query, hash) and records added.prs', () => {
    const { agent, project, task, actor } = setup();
    const pr = 'https://github.com/o/r/pull/7';
    const r = svc.tasks.addLinks(task.id, { prs: [`${pr}/`] }, actor);
    expect(r).toMatchObject({
      taskId: task.id,
      subtaskId: null,
      prs: [pr],
      added: { files: [], commits: [], prs: [pr] },
    });
    expect(linkActivity(task.id)[0]).toMatchObject({
      agentId: agent.id,
      payload: {
        subtaskId: null,
        added: { files: [], commits: [], prs: [pr] },
        removed: { files: [], commits: [] },
        before: { files: [], commits: [], prs: [] },
      },
    });
    // Duplicates after normalising: no activity, no events, no `added.prs`.
    events.length = 0;
    const n = linkActivity(task.id).length;
    const dup = svc.tasks.addLinks(task.id, { prs: [`${pr}?w=1`, `${pr}#discussion`] }, actor);
    expect(dup).toMatchObject({ prs: [pr], added: { files: [], commits: [] } });
    expect(dup.added).not.toHaveProperty('prs');
    expect(linkActivity(task.id)).toHaveLength(n);
    expect(events.filter((e) => e.type !== 'agent.changed')).toEqual([]);
    // A commit-only call keeps the task's prs in the result and records no `prs` key.
    const commit = svc.tasks.addLinks(task.id, { commits: ['abc1234'] }, actor);
    expect(commit.prs).toEqual([pr]);
    expect(linkActivity(task.id)[0]!.payload).toEqual({
      subtaskId: null,
      added: { files: [], commits: ['abc1234'] },
      removed: { files: [], commits: [] },
      before: { files: [], commits: [] },
    });
    expect(svc.tasks.get(task.id)!.prs).toEqual([pr]);
    const [listed] = svc.tasks.list(project.id);
    expect(listed).toMatchObject({ prCount: 1 });
    expect(listed).not.toHaveProperty('prs');
  });

  it('rejects prs together with subtaskId (task-level only), without writing', () => {
    const { task, sub, actor } = setup();
    expect(() =>
      svc.tasks.addLinks(task.id, { subtaskId: sub.id, prs: ['https://github.com/o/r/pull/1'] }, actor),
    ).toThrow(new InvalidInputError('prs are task-level: omit subtaskId'));
    expect(svc.tasks.get(task.id)!.prs).toEqual([]);
    expect(linkActivity(task.id)).toHaveLength(0);
  });

  it('throws ConflictError over 20 PRs per task, without writing', () => {
    const { task } = setup();
    const prs = Array.from({ length: 20 }, (_, i) => `https://github.com/o/r/pull/${i + 1}`);
    svc.tasks.addLinks(task.id, { prs });
    expect(() => svc.tasks.addLinks(task.id, { prs: ['https://github.com/o/r/pull/99'] })).toThrow(
      new ConflictError('Too many PRs linked (max 20)'),
    );
    expect(svc.tasks.get(task.id)!.prs).toHaveLength(20);
    // Re-adding a linked one is still fine at the cap.
    expect(svc.tasks.addLinks(task.id, { prs: [prs[0]!] }).prs).toHaveLength(20);
  });

  it('tasks.update with prs replaces the list and records removed/added prs in links.changed', () => {
    const { project, task, actor } = setup();
    const a = 'https://github.com/o/r/pull/1';
    const b = 'https://github.com/o/r/pull/2';
    svc.tasks.addLinks(task.id, { prs: [a] }, actor);
    const d = svc.tasks.update(task.id, { prs: [`${b}/`, b] }, actor);
    expect(d.prs).toEqual([b]);
    expect(linkActivity(task.id)[0]!.payload).toEqual({
      subtaskId: null,
      added: { files: [], commits: [], prs: [b] },
      removed: { files: [], commits: [], prs: [a] },
      before: { files: [], commits: [], prs: [a] },
    });
    expect(svc.activity.listForTask(task.id, 50).some((x) => x.type === 'task.updated')).toBe(false);
    const n = linkActivity(task.id).length;
    svc.tasks.update(task.id, { prs: [b] }, actor);
    expect(linkActivity(task.id)).toHaveLength(n);
    expect(svc.tasks.update(task.id, { prs: [] }, actor).prs).toEqual([]);
    expect(svc.tasks.list(project.id)[0]).toMatchObject({ prCount: 0 });
  });

  it('projects.update normalises repoUrl (trailing slash, .git) and null clears it', () => {
    const p = svc.projects.create({ name: 'r', repoUrl: 'https://github.com/me/r.git' });
    expect(p.repoUrl).toBe('https://github.com/me/r');
    expect(svc.projects.update(p.id, { repoUrl: 'https://gitlab.com/me/r/' }).repoUrl).toBe('https://gitlab.com/me/r');
    events.length = 0;
    svc.projects.update(p.id, { repoUrl: 'https://gitlab.com/me/r.git/' });
    expect(events).toEqual([]);
    expect(svc.projects.update(p.id, { repoUrl: null }).repoUrl).toBeNull();
    expect(svc.activity.listForProject(p.id, 5)[0]).toMatchObject({
      type: 'project.updated',
      payload: { changed: ['repoUrl'] },
    });
  });
});

describe('project notes', () => {
  const notesActivity = (projectId: string) =>
    svc.activity.listForProject(projectId, 50).filter((a) => a.type === 'project.notes_updated');

  it('getNotes returns version 0 and null notes for a project without notes; NotFoundError for unknown id', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(svc.projects.getNotes(p.id)).toEqual({
      projectId: p.id,
      notes: null,
      version: 0,
      updatedAt: null,
      updatedByName: null,
    });
    expect(() => svc.projects.getNotes('nope')).toThrow(NotFoundError);
    expect(() => svc.projects.setNotes('nope', { text: 'x' })).toThrow(NotFoundError);
  });

  it('setNotes replace stores trimmed text, bumps version, records project.notes_updated and emits project.changed after commit', () => {
    const p = svc.projects.create({ name: 'demo' });
    events.length = 0;
    const n = svc.projects.setNotes(p.id, { text: '  Use pnpm.\n\n' });
    expect(n).toMatchObject({ projectId: p.id, notes: '  Use pnpm.', version: 1, updatedByName: null });
    expect(n.updatedAt).toEqual(expect.any(String));
    expect(svc.projects.getNotes(p.id)).toEqual(n);
    expect(notesActivity(p.id)[0]).toMatchObject({
      taskId: null,
      agentId: null,
      payload: { mode: 'replace', version: 1, length: 11, prevLength: 0 },
    });
    expect(notesActivity(p.id)[0]!.payload).not.toHaveProperty('excerpt');
    expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
    expect(events).toContainEqual({ type: 'activity.added', projectId: p.id });
    expect(svc.projects.setNotes(p.id, { text: 'Second', mode: 'replace' })).toMatchObject({
      notes: 'Second',
      version: 2,
    });
  });

  it('a rejected write emits nothing', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.setNotes(p.id, { text: 'a' });
    events.length = 0;
    expect(() => svc.projects.setNotes(p.id, { text: 'b', baseVersion: 0 })).toThrow(ConflictError);
    expect(events).toEqual([]);
  });

  it('append adds a paragraph separated by a blank line; first append has no leading separator', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(svc.projects.setNotes(p.id, { text: '  First rule. ', mode: 'append' }).notes).toBe('First rule.');
    const n = svc.projects.setNotes(p.id, { text: 'Second rule.\n', mode: 'append' });
    expect(n).toMatchObject({ notes: 'First rule.\n\nSecond rule.', version: 2 });
    expect(notesActivity(p.id)[0]!.payload).toEqual({
      mode: 'append',
      version: 2,
      length: 'First rule.\n\nSecond rule.'.length,
      prevLength: 'First rule.'.length,
      excerpt: 'Second rule.',
    });
    svc.projects.setNotes(p.id, { text: 'x'.repeat(300), mode: 'append' });
    expect(notesActivity(p.id)[0]!.payload.excerpt).toBe('x'.repeat(120));
  });

  it('identical replace and empty append are no-ops (no activity, no event, same version)', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.setNotes(p.id, { text: 'Rule.' });
    events.length = 0;
    expect(svc.projects.setNotes(p.id, { text: 'Rule.  ' }).version).toBe(1);
    expect(svc.projects.setNotes(p.id, { text: '  \n ', mode: 'append' }).version).toBe(1);
    expect(events).toEqual([]);
    expect(notesActivity(p.id)).toHaveLength(1);
    // Clearing notes that are already empty is a no-op too.
    const q = svc.projects.create({ name: 'other' });
    events.length = 0;
    expect(svc.projects.setNotes(q.id, { text: '' }).version).toBe(0);
    expect(events).toEqual([]);
  });

  it('stale baseVersion throws ConflictError and writes nothing; a matching one writes', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.setNotes(p.id, { text: 'v1' });
    expect(() => svc.projects.setNotes(p.id, { text: 'v2', baseVersion: 0 })).toThrow(/now v1/);
    expect(() => svc.projects.setNotes(p.id, { text: 'more', mode: 'append', baseVersion: 5 })).toThrow(ConflictError);
    expect(svc.projects.getNotes(p.id)).toMatchObject({ notes: 'v1', version: 1 });
    expect(svc.projects.setNotes(p.id, { text: 'v2', baseVersion: 1 })).toMatchObject({ notes: 'v2', version: 2 });
  });

  it('append beyond PROJECT_NOTES_MAX throws ConflictError', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.setNotes(p.id, { text: 'a'.repeat(PROJECT_NOTES_MAX - 5) });
    expect(() => svc.projects.setNotes(p.id, { text: 'bbbb', mode: 'append' })).toThrow(/max 10000.*replace/);
    expect(svc.projects.getNotes(p.id).version).toBe(1);
    expect(svc.projects.setNotes(p.id, { text: 'bbb', mode: 'append' }).notes).toHaveLength(PROJECT_NOTES_MAX);
  });

  it('clearing keeps the row and increments version; getNotes returns notes null', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.projects.setNotes(p.id, { text: 'Rule.' });
    const n = svc.projects.setNotes(p.id, { text: '   ' });
    expect(n).toMatchObject({ notes: null, version: 2 });
    expect(svc.projects.getNotes(p.id)).toMatchObject({ notes: null, version: 2 });
    expect(notesActivity(p.id)[0]!.payload).toMatchObject({ mode: 'replace', version: 2, length: 0, prevLength: 5 });
    expect(svc.projects.setNotes(p.id, { text: 'Again', mode: 'append' })).toMatchObject({
      notes: 'Again',
      version: 3,
    });
  });

  it('records updatedByName from the actor and null for UI writes', () => {
    const { agent, project } = register('alice');
    const n = svc.projects.setNotes(project.id, { text: 'By alice', mode: 'append' }, { agentId: agent.id });
    expect(n.updatedByName).toBe('alice');
    expect(notesActivity(project.id)[0]).toMatchObject({ agentId: agent.id, agentName: 'alice' });
    expect(svc.projects.setNotes(project.id, { text: 'By UI' }).updatedByName).toBeNull();
    expect(svc.projects.getNotes(project.id).updatedByName).toBeNull();
  });

  it('shortenProjectNotes: short text unchanged; long text cut at a line break; hard cut when no break in the last third', () => {
    expect(shortenProjectNotes('abc\n', 10)).toEqual({ text: 'abc\n', truncated: false });
    expect(shortenProjectNotes('x'.repeat(10), 10)).toEqual({ text: 'x'.repeat(10), truncated: false });
    // Break at index 8 (>= 2/3 of 10): cut there, trailing whitespace trimmed.
    expect(shortenProjectNotes('aaaaaaa \nbbbbbb', 10)).toEqual({ text: 'aaaaaaa', truncated: true });
    // Only break at index 2 (< 2/3 of 10): hard cut at 10.
    expect(shortenProjectNotes('aa\nbbbbbbbbbbbb', 10)).toEqual({ text: 'aa\nbbbbbbb', truncated: true });
    const long = `${'r'.repeat(1200)}\n${'s'.repeat(1000)}`;
    expect(shortenProjectNotes(long)).toEqual({ text: 'r'.repeat(1200), truncated: true });
    expect(PROJECT_NOTES_SHORT_MAX).toBe(1500);
  });

  it('agents.register returns projectNotes null / full / truncated short form', () => {
    const first = register('alice');
    expect(first.projectNotes).toBeNull();
    svc.projects.setNotes(first.project.id, { text: 'Use pnpm.' });
    expect(register('alice').projectNotes).toEqual({ text: 'Use pnpm.', truncated: false, version: 1 });
    svc.projects.setNotes(first.project.id, { text: `${'a'.repeat(1400)}\n${'b'.repeat(2000)}` });
    expect(register('alice').projectNotes).toEqual({ text: 'a'.repeat(1400), truncated: true, version: 2 });
  });
});

describe('templates', () => {
  const templateActivity = (projectId: string) =>
    svc.activity.listForProject(projectId, 50).filter((a) => a.type.startsWith('template.'));
  const steps = ['Run tests', 'Update docs', 'Typecheck'];

  it('create/list/update/delete record template.* activity and emit template.changed after commit', () => {
    const p = svc.projects.create({ name: 'demo' });
    events.length = 0;
    const t = svc.templates.create(p.id, { name: 'feature', description: 'Feature work', subtasks: steps });
    expect(t).toMatchObject({ projectId: p.id, name: 'feature', description: 'Feature work', subtasks: steps });
    svc.templates.create(p.id, { name: 'Bugfix', subtasks: ['Add a failing test'] });
    expect(svc.templates.list(p.id).map((x) => x.name)).toEqual(['Bugfix', 'feature']);
    expect(events).toContainEqual({ type: 'template.changed', projectId: p.id });
    expect(events).toContainEqual({ type: 'activity.added', projectId: p.id });

    const u = svc.templates.update(t.id, { name: 'Feature', description: null, subtasks: ['Implement', ...steps] });
    expect(u).toMatchObject({ name: 'Feature', description: null, subtasks: ['Implement', ...steps] });
    expect(svc.templates.get(t.id)).toEqual(u);
    svc.templates.delete(t.id);
    expect(svc.templates.get(t.id)).toBeNull();
    expect(() => svc.templates.delete(t.id)).toThrow(NotFoundError);
    expect(() => svc.templates.list('nope')).toThrow(NotFoundError);

    expect(
      templateActivity(p.id)
        .reverse()
        .map((a) => [a.type, a.payload, a.taskId]),
    ).toEqual([
      ['template.created', { name: 'feature', stepCount: 3 }, null],
      ['template.created', { name: 'Bugfix', stepCount: 1 }, null],
      ['template.updated', { name: 'Feature', changed: ['name', 'description', 'subtasks'] }, null],
      ['template.deleted', { name: 'Feature' }, null],
    ]);
  });

  it('a failed mutation emits nothing; activity is credited to the agent', () => {
    const { agent, project } = register();
    const t = svc.templates.create(project.id, { name: 'feature', subtasks: steps }, { agentId: agent.id });
    expect(templateActivity(project.id)[0]).toMatchObject({ agentId: agent.id, agentName: 'alice' });
    events.length = 0;
    expect(() => svc.templates.create(project.id, { name: 'FEATURE', subtasks: steps })).toThrow(ConflictError);
    expect(() => svc.templates.update('nope', { name: 'x' })).toThrow(NotFoundError);
    expect(events).toEqual([]);
    expect(svc.templates.mustGet(t.id).name).toBe('feature');
  });

  it('names are unique per project case-insensitively (ConflictError); same name allowed in another project', () => {
    const p = svc.projects.create({ name: 'demo' });
    const q = svc.projects.create({ name: 'other' });
    svc.templates.create(p.id, { name: 'Feature', subtasks: steps });
    const b = svc.templates.create(p.id, { name: 'bugfix', subtasks: steps });
    expect(() => svc.templates.create(p.id, { name: 'feature', subtasks: steps })).toThrow(/already exists: feature/);
    expect(() => svc.templates.update(b.id, { name: 'FEATURE' })).toThrow(ConflictError);
    expect(svc.templates.create(q.id, { name: 'feature', subtasks: steps }).projectId).toBe(q.id);
    expect(svc.templates.getByName(p.id, 'FEATURE')?.name).toBe('Feature');
    // Changing only the case of its own name is a rename, not a conflict.
    expect(svc.templates.update(b.id, { name: 'Bugfix' }).name).toBe('Bugfix');
  });

  it('update with no changes writes no activity and emits nothing', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.templates.create(p.id, { name: 'feature', description: 'd', subtasks: steps });
    events.length = 0;
    const before = templateActivity(p.id).length;
    expect(svc.templates.update(t.id, { name: 'feature', description: 'd', subtasks: [...steps] })).toEqual(t);
    expect(svc.templates.update(t.id, {})).toEqual(t);
    expect(templateActivity(p.id)).toHaveLength(before);
    expect(events).toEqual([]);
  });

  it('upsertByName creates, then replaces steps/description and reports created=false', () => {
    const p = svc.projects.create({ name: 'demo' });
    const first = svc.templates.upsertByName({ projectId: p.id, name: 'Feature', description: 'v1', subtasks: steps });
    expect(first).toMatchObject({ created: true, template: { name: 'Feature', description: 'v1', subtasks: steps } });
    const kept = svc.templates.upsertByName({ projectId: p.id, name: 'feature', subtasks: ['Only step'] });
    expect(kept).toMatchObject({
      created: false,
      template: { id: first.template.id, name: 'Feature', description: 'v1', subtasks: ['Only step'] },
    });
    const cleared = svc.templates.upsertByName({
      projectId: p.id,
      name: 'FEATURE',
      description: null,
      subtasks: ['Only step'],
    });
    expect(cleared.template.description).toBeNull();
    expect(svc.templates.list(p.id)).toHaveLength(1);
    expect(templateActivity(p.id).map((a) => a.payload)).toEqual([
      { name: 'Feature', changed: ['description'] },
      { name: 'Feature', changed: ['subtasks'] },
      { name: 'Feature', stepCount: 3 },
    ]);
    expect(() => svc.templates.upsertByName({ projectId: 'nope', name: 'x', subtasks: ['a'] })).toThrow(NotFoundError);
  });

  it('deleteByName removes by case-insensitive name; unknown name lists the available ones', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(() => svc.templates.deleteByName(p.id, 'feature')).toThrow('Template not found: feature (none defined)');
    svc.templates.create(p.id, { name: 'feature', subtasks: steps });
    svc.templates.create(p.id, { name: 'bugfix', subtasks: steps });
    expect(() => svc.templates.deleteByName(p.id, 'chore')).toThrow(
      'Template not found: chore (available: bugfix, feature)',
    );
    expect(svc.templates.deleteByName(p.id, 'BUGFIX').name).toBe('bugfix');
    expect(svc.templates.list(p.id).map((t) => t.name)).toEqual(['feature']);
  });

  it('tasks.create with template: explicit subtasks first, then template steps, positions 1..n, all todo', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.templates.create(p.id, { name: 'feature', subtasks: steps });
    const task = svc.tasks.create({
      projectId: p.id,
      title: 'Add X',
      subtasks: ['Implement X', 'Run tests'],
      template: 'Feature',
    });
    expect(task.subtasks.map((s) => [s.position, s.title, s.status])).toEqual([
      [1, 'Implement X', 'todo'],
      [2, 'Run tests', 'todo'],
      [3, 'Run tests', 'todo'],
      [4, 'Update docs', 'todo'],
      [5, 'Typecheck', 'todo'],
    ]);
    const only = svc.tasks.create({ projectId: p.id, title: 'Y', template: 'feature', status: 'done' });
    expect(only.subtasks.map((s) => s.title)).toEqual(steps);
    expect(only.status).toBe('done');
  });

  it('tasks.create with unknown template throws NotFoundError listing available names, writes and emits nothing', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.templates.create(p.id, { name: 'feature', subtasks: steps });
    events.length = 0;
    const acts = svc.activity.listForProject(p.id, 50).length;
    expect(() => svc.tasks.create({ projectId: p.id, title: 'X', subtasks: ['a'], template: 'feat' })).toThrow(
      'Template not found: feat (available: feature)',
    );
    expect(svc.tasks.list(p.id)).toEqual([]);
    expect(svc.activity.listForProject(p.id, 50)).toHaveLength(acts);
    expect(events).toEqual([]);
  });

  it('task.created payload carries the canonical template name (only when used)', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.templates.create(p.id, { name: 'Feature', subtasks: steps });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', subtasks: ['x'], template: 'feature' });
    const b = svc.tasks.create({ projectId: p.id, title: 'B', subtasks: ['x'] });
    const created = (id: string) => svc.activity.listForTask(id).find((x) => x.type === 'task.created')!.payload;
    expect(created(a.id)).toEqual({
      title: 'A',
      key: 'DEM-1',
      subtaskCount: 4,
      status: 'todo',
      priority: 'p2',
      template: 'Feature',
    });
    expect(created(b.id)).toEqual({ title: 'B', key: 'DEM-2', subtaskCount: 1, status: 'todo', priority: 'p2' });
  });

  it('editing or deleting a template leaves tasks created from it unchanged', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.templates.create(p.id, { name: 'feature', subtasks: steps });
    const task = svc.tasks.create({ projectId: p.id, title: 'A', template: 'feature' });
    svc.templates.update(t.id, { subtasks: ['Something else'] });
    expect(svc.tasks.get(task.id)!.subtasks.map((s) => s.title)).toEqual(steps);
    svc.templates.delete(t.id);
    expect(svc.tasks.get(task.id)!.subtasks.map((s) => s.title)).toEqual(steps);
  });

  it('register returns template names sorted', () => {
    expect(register().templates).toEqual([]);
    const { project } = register();
    svc.templates.create(project.id, { name: 'feature', subtasks: steps });
    svc.templates.create(project.id, { name: 'Bugfix', subtasks: steps });
    expect(register('bob').templates).toEqual(['Bugfix', 'feature']);
  });
});

describe('milestones', () => {
  const milestoneActivity = (projectId: string) =>
    svc.activity.listForProject(projectId, 50).filter((a) => a.type.startsWith('milestone.'));

  it('create/list/update/delete record milestone.* activity and emit milestone.changed after commit', () => {
    const p = svc.projects.create({ name: 'demo' });
    events.length = 0;
    const m = svc.milestones.create(p.id, { name: 'v1.0', description: 'First release', dueDate: '2026-12-01' });
    expect(m).toMatchObject({ projectId: p.id, name: 'v1.0', description: 'First release', dueDate: '2026-12-01' });
    svc.milestones.create(p.id, { name: 'Beta' });
    expect(svc.milestones.list(p.id).map((x) => [x.name, x.taskCounts])).toEqual([
      ['Beta', { total: 0, todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 }],
      ['v1.0', { total: 0, todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0 }],
    ]);
    expect(events).toContainEqual({ type: 'milestone.changed', projectId: p.id });
    expect(events).toContainEqual({ type: 'activity.added', projectId: p.id });

    const u = svc.milestones.update(m.id, { name: 'V1', description: null, dueDate: null });
    expect(u).toMatchObject({ name: 'V1', description: null, dueDate: null });
    expect(svc.milestones.get(m.id)).toEqual(u);
    events.length = 0;
    expect(svc.milestones.update(m.id, { name: 'V1' })).toEqual(u);
    expect(events).toEqual([]);
    svc.milestones.delete(m.id);
    expect(svc.milestones.get(m.id)).toBeNull();
    expect(() => svc.milestones.delete(m.id)).toThrow(NotFoundError);
    expect(() => svc.milestones.list('nope')).toThrow(NotFoundError);

    expect(
      milestoneActivity(p.id)
        .reverse()
        .map((a) => [a.type, a.payload, a.taskId]),
    ).toEqual([
      ['milestone.created', { name: 'v1.0', dueDate: '2026-12-01' }, null],
      ['milestone.created', { name: 'Beta' }, null],
      ['milestone.updated', { name: 'V1', changed: ['name', 'description', 'dueDate'] }, null],
      ['milestone.deleted', { name: 'V1', detachedTasks: 0, milestoneId: expect.any(String), taskIds: [] }, null],
    ]);
  });

  it('names are unique per project case-insensitively; activity is credited to the agent', () => {
    const { agent, project } = register();
    svc.milestones.create(project.id, { name: 'v1.0' }, { agentId: agent.id });
    expect(milestoneActivity(project.id)[0]).toMatchObject({ agentId: agent.id, agentName: 'alice' });
    events.length = 0;
    expect(() => svc.milestones.create(project.id, { name: 'V1.0' })).toThrow(ConflictError);
    expect(() => svc.milestones.update('nope', { name: 'x' })).toThrow(NotFoundError);
    expect(events).toEqual([]);
    const other = svc.projects.create({ name: 'other' });
    expect(svc.milestones.create(other.id, { name: 'v1.0' }).name).toBe('v1.0');
    const b = svc.milestones.create(other.id, { name: 'beta' });
    expect(() => svc.milestones.update(b.id, { name: 'V1.0' })).toThrow(ConflictError);
    expect(() => svc.milestones.deleteByName(project.id, 'chore')).toThrow(
      'Milestone not found: chore (available: v1.0)',
    );
    expect(() => svc.milestones.deleteByName(svc.projects.create({ name: 'empty' }).id, 'x')).toThrow(
      'Milestone not found: x (none defined)',
    );
    expect(svc.milestones.deleteByName(other.id, 'BETA').name).toBe('beta');
  });

  it('upsertByName creates, then updates only the given fields and reports created=false', () => {
    const p = svc.projects.create({ name: 'demo' });
    const first = svc.milestones.upsertByName({ projectId: p.id, name: 'v1.0', description: 'First' });
    expect(first.created).toBe(true);
    const second = svc.milestones.upsertByName({ projectId: p.id, name: 'V1.0', dueDate: '2026-12-01' });
    expect(second).toMatchObject({
      created: false,
      milestone: { id: first.milestone.id, name: 'v1.0', description: 'First', dueDate: '2026-12-01' },
    });
    const third = svc.milestones.upsertByName({ projectId: p.id, name: 'v1.0' });
    expect(third.milestone).toEqual(second.milestone);
    expect(svc.milestones.list(p.id)).toHaveLength(1);
  });

  it('forecast keeps tasks that left the milestone while they were in it', () => {
    const p = svc.projects.create({ name: 'demo' });
    const m = svc.milestones.create(p.id, { name: 'v1.0', dueDate: '2099-01-01' });
    const other = svc.milestones.create(p.id, { name: 'v2.0' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', milestoneId: m.id });
    const gone = svc.tasks.create({ projectId: p.id, title: 'Gone', milestoneId: m.id });
    svc.tasks.update(gone.id, { status: 'done' });
    svc.tasks.update(gone.id, { milestoneId: other.id });
    const move = svc.activity.listForTask(gone.id).find((r) => r.type === 'task.updated')!;
    expect(move.payload).toMatchObject({ changed: ['milestoneId'], milestoneId: { from: m.id, to: other.id } });
    const f = svc.milestones.forecast(m.id, Date.now() + 60_000);
    // Only A is in the milestone now (open: 1), but Gone's closing while it was in still counts as throughput.
    expect(f.open).toBe(1);
    expect(f.velocityPerDay).toBe(1);
    expect(svc.tasks.mustGet(a.id).milestoneId).toBe(m.id);
  });

  it('forecast and atRisk replay only milestone-relevant activity, with the same result as the full log', () => {
    const p = svc.projects.create({ name: 'demo' });
    const m = svc.milestones.create(p.id, { name: 'v1.0', dueDate: '2026-01-01' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', milestoneId: m.id });
    const b = svc.tasks.create({ projectId: p.id, title: 'B' });
    svc.tasks.update(a.id, { title: 'A2', description: 'noise' });
    svc.tasks.update(a.id, { status: 'done' });
    svc.tasks.update(b.id, { title: 'B2' });
    svc.tasks.update(b.id, { milestoneId: m.id });
    svc.tasks.update(b.id, { description: 'more noise' });
    const nowMs = Date.now() + 3 * 86_400_000;

    const ids = [a.id, b.id];
    const all = ids
      .flatMap((id) => svc.activity.listForTask(id))
      .filter((r) => ['task.created', 'task.status_changed', 'task.updated'].includes(r.type));
    all.sort((x, y) => x.createdAt.localeCompare(y.createdAt));
    const expected = computeMilestoneForecast({
      milestone: m,
      tasks: ids.map((id) => svc.tasks.mustGet(id)),
      rows: all.map((r) => ({ type: r.type, taskId: r.taskId, payload: r.payload, createdAt: r.createdAt })),
      now: nowMs,
    });
    expect(svc.milestones.forecast(m.id, nowMs)).toEqual(expected);
    expect(expected.open).toBe(1);

    // Past due with open work: at risk; once everything is done it drops out without replaying anything.
    expect(svc.milestones.atRisk(new Map([[p.id, 'demo']]), nowMs).map((x) => x.name)).toEqual(['v1.0']);
    svc.tasks.update(b.id, { status: 'done' });
    expect(svc.milestones.atRisk(new Map([[p.id, 'demo']]), nowMs)).toEqual([]);
  });

  it('tasks carry a milestone by name or id; list filters by milestone / none; counts follow status', () => {
    const p = svc.projects.create({ name: 'demo' });
    const v1 = svc.milestones.create(p.id, { name: 'v1.0' });
    const v2 = svc.milestones.create(p.id, { name: 'v2.0' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', milestone: 'V1.0' });
    const b = svc.tasks.create({ projectId: p.id, title: 'B', milestoneId: v1.id, status: 'done' });
    const c = svc.tasks.create({ projectId: p.id, title: 'C' });
    expect([a.milestoneId, b.milestoneId, c.milestoneId]).toEqual([v1.id, v1.id, null]);
    expect(svc.activity.listForTask(a.id).find((x) => x.type === 'task.created')!.payload).toEqual({
      title: 'A',
      key: 'DEM-1',
      subtaskCount: 0,
      status: 'todo',
      priority: 'p2',
      milestone: 'v1.0',
    });
    const titles = (filter: Parameters<Services['tasks']['list']>[1]) =>
      svc.tasks.list(p.id, filter).map((t) => t.title);
    expect(titles({ milestone: v1.id })).toEqual(['A', 'B']);
    expect(titles({ milestone: v2.id })).toEqual([]);
    expect(titles({ milestone: 'none' })).toEqual(['C']);
    expect(titles({ milestone: v1.id, status: ['done'] })).toEqual(['B']);
    expect(svc.milestones.list(p.id).map((m) => [m.name, m.taskCounts.total, m.taskCounts.done])).toEqual([
      ['v1.0', 2, 1],
      ['v2.0', 0, 0],
    ]);

    // Move by name, by id, and clear; task.updated records the changed field.
    events.length = 0;
    expect(svc.tasks.update(c.id, { milestone: 'v2.0' }).milestoneId).toBe(v2.id);
    expect(svc.tasks.update(a.id, { milestoneId: v2.id }).milestoneId).toBe(v2.id);
    expect(svc.tasks.update(b.id, { milestoneId: null }).milestoneId).toBeNull();
    expect(svc.tasks.update(b.id, { milestone: null }).milestoneId).toBeNull();
    expect(svc.activity.listForTask(c.id).find((x) => x.type === 'task.updated')!.payload).toEqual({
      changed: ['milestoneId'],
      milestoneId: { from: null, to: v2.id },
      before: { milestoneId: null },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: p.id, taskId: c.id, status: 'todo' });
    expect(titles({ milestone: v2.id })).toEqual(['A', 'C']);
    expect(titles({ milestone: 'none' })).toEqual(['B']);
    // `milestone` (name) wins over `milestoneId` when both are given.
    expect(svc.tasks.update(a.id, { milestone: 'v1.0', milestoneId: v2.id }).milestoneId).toBe(v1.id);
    // Deleted tasks are not counted.
    svc.tasks.delete(c.id);
    expect(svc.milestones.list(p.id).find((m) => m.id === v2.id)!.taskCounts.total).toBe(0);
  });

  it('unknown or foreign milestones are rejected before anything is written', () => {
    const p = svc.projects.create({ name: 'demo' });
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.milestones.create(other.id, { name: 'theirs' });
    svc.milestones.create(p.id, { name: 'v1.0' });
    events.length = 0;
    const acts = svc.activity.listForProject(p.id, 50).length;
    expect(() => svc.tasks.create({ projectId: p.id, title: 'X', milestone: 'v3' })).toThrow(
      'Milestone not found: v3 (available: v1.0)',
    );
    expect(() => svc.tasks.create({ projectId: p.id, title: 'X', milestoneId: 'nope' })).toThrow(NotFoundError);
    expect(() => svc.tasks.create({ projectId: p.id, title: 'X', milestoneId: foreign.id })).toThrow(ConflictError);
    expect(svc.tasks.list(p.id)).toEqual([]);
    expect(svc.activity.listForProject(p.id, 50)).toHaveLength(acts);
    expect(events).toEqual([]);
    const t = svc.tasks.create({ projectId: p.id, title: 'T' });
    expect(() => svc.tasks.update(t.id, { milestoneId: foreign.id })).toThrow(
      'Milestone theirs belongs to another project',
    );
    expect(svc.tasks.get(t.id)!.milestoneId).toBeNull();
  });

  it('deleting a milestone detaches its tasks (live and deleted) and emits task.changed', () => {
    const p = svc.projects.create({ name: 'demo' });
    const m = svc.milestones.create(p.id, { name: 'v1.0' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', milestone: 'v1.0' });
    const d = svc.tasks.create({ projectId: p.id, title: 'D', milestone: 'v1.0' });
    svc.tasks.delete(d.id);
    events.length = 0;
    svc.milestones.delete(m.id);
    expect(svc.tasks.get(a.id)!.milestoneId).toBeNull();
    expect(svc.tasks.get(d.id, { includeDeleted: true })!.milestoneId).toBeNull();
    expect(milestoneActivity(p.id)[0]).toMatchObject({
      type: 'milestone.deleted',
      payload: { name: 'v1.0', detachedTasks: 1 },
    });
    expect(events).toContainEqual({ type: 'milestone.changed', projectId: p.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: p.id });
    expect(svc.tasks.list(p.id, { milestone: 'none' }).map((t) => t.title)).toEqual(['A']);
  });

  it('register returns milestone names sorted', () => {
    expect(register().milestones).toEqual([]);
    const { project } = register();
    svc.milestones.create(project.id, { name: 'v2.0' });
    svc.milestones.create(project.id, { name: 'Beta' });
    expect(register('bob').milestones).toEqual(['Beta', 'v2.0']);
  });
});

describe('task sprints', () => {
  // The sprints service comes later: rows go in directly (CONTRACT "Sprints").
  const insertSprint = (projectId: string, id: string, name: string, state: 'planned' | 'active' | 'completed') => {
    const ts = new Date().toISOString();
    sqlite
      .prepare(
        'INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, projectId, name, '2026-10-01', '2026-10-14', state, ts, ts);
    return id;
  };
  const lastUpdated = (taskId: string) =>
    svc.tasks.mustGet(taskId).activity.find((a) => a.type === 'task.updated')?.payload;
  const setup = () => {
    const { project } = register();
    const planned = insertSprint(project.id, 'sp-planned', 'Sprint 2', 'planned');
    const active = insertSprint(project.id, 'sp-active', 'Sprint 1', 'active');
    const completed = insertSprint(project.id, 'sp-done', 'Sprint 0', 'completed');
    return { project, planned, active, completed };
  };

  it('create plans a task by sprintId, by name (case-insensitive) or `active`; the backlog by default', () => {
    const { project, planned, active } = setup();
    expect(svc.tasks.create({ projectId: project.id, title: 'A' }).sprintId).toBeNull();
    expect(svc.tasks.create({ projectId: project.id, title: 'B', sprintId: planned }).sprintId).toBe(planned);
    const c = svc.tasks.create({ projectId: project.id, title: 'C', sprint: 'sprint 2' });
    expect(c.sprintId).toBe(planned);
    expect(svc.tasks.create({ projectId: project.id, title: 'D', sprint: 'ACTIVE' }).sprintId).toBe(active);
    // `sprint` wins over `sprintId`.
    expect(svc.tasks.create({ projectId: project.id, title: 'E', sprintId: planned, sprint: 'active' }).sprintId).toBe(
      active,
    );
    expect(c.activity.find((a) => a.type === 'task.created')?.payload).toMatchObject({ sprint: 'Sprint 2' });
    const many = svc.tasks.createMany({ projectId: project.id, tasks: [{ title: 'F', sprint: 'active' }] });
    expect(svc.tasks.mustGet(many.tasks[0]!.id).sprintId).toBe(active);
  });

  it('update moves a task between sprints and to the backlog, recording sprintId {from, to} and before.sprintId', () => {
    const { project, planned, active } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'A' });
    events.length = 0;
    expect(svc.tasks.update(t.id, { sprint: 'Sprint 2' }).sprintId).toBe(planned);
    expect(lastUpdated(t.id)).toEqual({
      changed: ['sprintId'],
      sprintId: { from: null, to: planned },
      before: { sprintId: null },
    });
    expect(events.some((e) => e.type === 'task.changed' && e.taskId === t.id)).toBe(true);
    expect(svc.tasks.update(t.id, { sprintId: active }).sprintId).toBe(active);
    expect(lastUpdated(t.id)).toMatchObject({ sprintId: { from: planned, to: active }, before: { sprintId: planned } });
    expect(svc.tasks.update(t.id, { sprint: null }).sprintId).toBeNull();
    expect(lastUpdated(t.id)).toMatchObject({ sprintId: { from: active, to: null } });
    // Same sprint again: a no-op, nothing recorded.
    const n = svc.tasks.mustGet(t.id).activity.length;
    svc.tasks.update(t.id, { sprintId: null });
    expect(svc.tasks.mustGet(t.id).activity.length).toBe(n);
  });

  it("rejects an unknown sprint, a missing active one, another project's and a completed (read-only) target", () => {
    const { project, completed } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'A' });
    expect(() => svc.tasks.update(t.id, { sprint: 'nope' })).toThrow(
      'Sprint not found: nope (available: Sprint 1, Sprint 2)',
    );
    expect(() => svc.tasks.update(t.id, { sprintId: 'missing' })).toThrow(NotFoundError);
    const other = register('bob', 'other').project;
    const foreign = insertSprint(other.id, 'sp-other', 'Foreign', 'planned');
    expect(() => svc.tasks.update(t.id, { sprintId: foreign })).toThrow('Sprint Foreign belongs to another project');
    expect(() => svc.tasks.create({ projectId: other.id, title: 'X', sprint: 'active' })).toThrow(
      'No active sprint in this project',
    );
    expect(() => svc.tasks.update(t.id, { sprintId: completed })).toThrow(ConflictError);
    expect(() => svc.tasks.update(t.id, { sprint: 'sprint 0' })).toThrow('Sprint Sprint 0 is completed (read-only)');
    expect(() => svc.tasks.create({ projectId: project.id, title: 'B', sprintId: completed })).toThrow(ConflictError);
    expect(svc.tasks.mustGet(t.id).sprintId).toBeNull();
  });

  it('a task in a completed sprint may leave it, and naming its own sprint again is a no-op', () => {
    const { project, planned, completed } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'A' });
    sqlite.prepare('UPDATE tasks SET sprint_id = ? WHERE id = ?').run(completed, t.id);
    expect(svc.tasks.update(t.id, { sprintId: completed, priority: 'p1' }).priority).toBe('p1');
    expect(svc.tasks.update(t.id, { sprintId: planned }).sprintId).toBe(planned);
    expect(lastUpdated(t.id)).toMatchObject({ sprintId: { from: completed, to: planned } });
  });

  it('tasks.list filters by sprint: none (backlog), active, an id; active without an active sprint matches nothing', () => {
    const { project, planned, active } = setup();
    svc.tasks.create({ projectId: project.id, title: 'backlog' });
    svc.tasks.create({ projectId: project.id, title: 'now', sprintId: active });
    svc.tasks.create({ projectId: project.id, title: 'next', sprintId: planned });
    const titles = (filter: Parameters<Services['tasks']['list']>[1]) =>
      svc.tasks
        .list(project.id, filter)
        .map((t) => t.title)
        .sort();
    expect(titles({ sprint: 'none' })).toEqual(['backlog']);
    expect(titles({ sprint: 'active' })).toEqual(['now']);
    expect(titles({ sprint: planned })).toEqual(['next']);
    expect(titles({})).toEqual(['backlog', 'next', 'now']);
    sqlite.prepare("UPDATE sprints SET state = 'completed' WHERE id = ?").run(active);
    expect(titles({ sprint: 'active' })).toEqual([]);
    expect(svc.tasks.page(project.id, TaskPageQuerySchema.parse({ sprint: 'none' })).items.map((t) => t.title)).toEqual(
      ['backlog'],
    );
  });
});

describe('definition of done', () => {
  const dodActivity = (taskId: string) =>
    svc.activity
      .listForTask(taskId, 50)
      .filter((a) => a.type === 'task.status_changed' || a.type === 'task.updated')
      .reverse()
      .map((a) => [a.type, a.payload]);
  const withDod = (texts = ['Tests pass', 'Docs updated', 'Typecheck']) => {
    const p = svc.projects.create({ name: 'demo' });
    return svc.projects.update(p.id, { definitionOfDone: texts });
  };

  it('register_agent seeds the default DoD once into an existing project with an empty one', () => {
    const p = svc.projects.create({ name: 'old' });
    svc.projects.update(p.id, { definitionOfDone: [] });
    // simulate a project from before the default: no activity about the DoD
    sqlite.prepare('DELETE FROM activity WHERE project_id = ?').run(p.id);
    const reg = svc.agents.register({ name: 'a1', project: 'old' });
    expect(reg.project.definitionOfDone).toHaveLength(3);
    const seeded = () => svc.activity.listForProject(p.id, 50).filter((a) => a.type === 'project.dod_seeded');
    expect(seeded()).toHaveLength(1);
    svc.agents.register({ name: 'a2', project: 'old' });
    expect(seeded()).toHaveLength(1);
  });

  it('a DoD cleared by a human is not seeded again on register', () => {
    const p = svc.projects.create({ name: 'cleared' });
    svc.projects.update(p.id, { definitionOfDone: [] });
    const reg = svc.agents.register({ name: 'a1', project: 'cleared' });
    expect(reg.project.definitionOfDone).toEqual([]);
    expect(svc.projects.get(p.id)?.definitionOfDone).toEqual([]);
  });

  it('projects.update sets definitionOfDone, keeps ids for unchanged texts and records project.updated', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(p.definitionOfDone.map((i) => i.text)).toEqual([
      'Merged to the default branch via PR',
      'Typecheck and tests green on the merged main',
      'No commits left on an unpushed branch',
    ]);
    events.length = 0;
    const a = svc.projects.update(p.id, { definitionOfDone: ['Tests pass', ' Docs updated '] });
    expect(a.definitionOfDone.map((i) => i.text)).toEqual(['Tests pass', 'Docs updated']);
    expect(new Set(a.definitionOfDone.map((i) => i.id)).size).toBe(2);
    expect(events).toContainEqual({ type: 'project.changed', projectId: p.id });
    const [tests, docs] = a.definitionOfDone;
    const b = svc.projects.update(p.id, { definitionOfDone: ['Docs updated', 'Lint clean', 'Tests pass'] });
    expect(b.definitionOfDone[0]).toEqual(docs);
    expect(b.definitionOfDone[2]).toEqual(tests);
    expect([tests!.id, docs!.id]).not.toContain(b.definitionOfDone[1]!.id);
    expect(svc.projects.mustGet(p.id).definitionOfDone).toEqual(b.definitionOfDone);
    expect(svc.projects.update(p.id, { definitionOfDone: [] }).definitionOfDone).toEqual([]);
    const updates = svc.activity.listForProject(p.id, 50).filter((x) => x.type === 'project.updated');
    expect(updates.map((x) => x.payload)).toEqual([
      { changed: ['definitionOfDone'] },
      { changed: ['definitionOfDone'] },
      { changed: ['definitionOfDone'] },
    ]);
  });

  it('projects.update with an identical list is a no-op (no activity, no event)', () => {
    const p = withDod();
    events.length = 0;
    const before = svc.activity.listForProject(p.id, 50).length;
    expect(svc.projects.update(p.id, { definitionOfDone: ['Tests pass', 'Docs updated', 'Typecheck'] })).toEqual(p);
    expect(svc.activity.listForProject(p.id, 50)).toHaveLength(before);
    expect(events).toEqual([]);
  });

  it('tasks.update to done snapshots the DoD with confirmed ids and records dod counts on status_changed', () => {
    const p = withDod();
    const [tests, docs, tc] = p.definitionOfDone;
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    expect(t.dodCheck).toBeNull();
    const done = svc.tasks.update(t.id, { status: 'done', dodConfirmed: [tests!.id, tc!.id, tests!.id] });
    expect(done.dodCheck?.items).toEqual([
      { ...tests, confirmed: true },
      { ...docs, confirmed: false },
      { ...tc, confirmed: true },
    ]);
    expect(done.dodCheck?.checkedAt).toEqual(expect.any(String));
    expect(svc.tasks.list(p.id)[0]!.dodCheck).toEqual(done.dodCheck);
    expect(dodActivity(t.id)).toEqual([
      ['task.status_changed', { from: 'todo', to: 'done', dod: { confirmed: 2, total: 3 } }],
    ]);
  });

  it('tasks.update to done without dodConfirmed succeeds (no hard block) with all items unconfirmed', () => {
    const { agent, project } = register();
    svc.projects.update(project.id, { definitionOfDone: ['Tests pass'] });
    const t = svc.tasks.create({ projectId: project.id, title: 'x', agentId: agent.id });
    const done = svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    expect(done.status).toBe('done');
    expect(done.dodCheck?.items.map((i) => i.confirmed)).toEqual([false]);
  });

  it('tasks.update with an unknown dodConfirmed id throws ConflictError listing the items and writes nothing', () => {
    const p = withDod(['Tests pass']);
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    events.length = 0;
    const call = () => svc.tasks.update(t.id, { status: 'done', notes: 'n', dodConfirmed: ['nope'] });
    expect(call).toThrow(ConflictError);
    expect(call).toThrow(`Unknown DoD item ids: nope. Current items: ${p.definitionOfDone[0]!.id}=Tests pass`);
    expect(svc.tasks.get(t.id)).toMatchObject({ status: 'todo', notes: null, dodCheck: null });
    expect(events).toEqual([]);
  });

  it('tasks.update dodConfirmed on a done task replaces the set and records task.updated [dodCheck]', () => {
    const p = withDod(['Tests pass', 'Docs updated']);
    const [tests, docs] = p.definitionOfDone;
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    svc.tasks.update(t.id, { status: 'done', dodConfirmed: [tests!.id] });
    const after = svc.tasks.update(t.id, { dodConfirmed: [docs!.id] });
    expect(after.dodCheck?.items.map((i) => i.confirmed)).toEqual([false, true]);
    // The same set again is a no-op.
    events.length = 0;
    svc.tasks.update(t.id, { dodConfirmed: [docs!.id] });
    expect(events).toEqual([]);
    expect(() => svc.tasks.update(t.id, { dodConfirmed: ['nope'] })).toThrow(ConflictError);
    expect(dodActivity(t.id)).toEqual([
      ['task.status_changed', { from: 'todo', to: 'done', dod: { confirmed: 1, total: 2 } }],
      ['task.updated', { changed: ['dodCheck'] }],
    ]);
  });

  it('tasks.update dodConfirmed on a non-done task throws ConflictError', () => {
    const p = withDod(['Tests pass']);
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    const id = p.definitionOfDone[0]!.id;
    expect(() => svc.tasks.update(t.id, { dodConfirmed: [id] })).toThrow(
      'dodConfirmed only applies when the task is or becomes done',
    );
    svc.tasks.update(t.id, { status: 'done' });
    expect(() => svc.tasks.update(t.id, { status: 'in_progress', dodConfirmed: [id] })).toThrow(ConflictError);
  });

  it('reopening a done task clears dodCheck; re-done takes a fresh snapshot', () => {
    const p = withDod(['Tests pass']);
    const id = p.definitionOfDone[0]!.id;
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    svc.tasks.update(t.id, { status: 'done', dodConfirmed: [id] });
    expect(svc.tasks.update(t.id, { status: 'in_progress' }).dodCheck).toBeNull();
    // biome-ignore lint/suspicious/noNonNullAssertedOptionalChain: test; a missing dodCheck must fail the assertion
    expect(svc.tasks.update(t.id, { status: 'done' }).dodCheck?.items[0]!.confirmed).toBe(false);
    expect(dodActivity(t.id).map(([, payload]) => payload)).toEqual([
      { from: 'todo', to: 'done', dod: { confirmed: 1, total: 1 } },
      { from: 'done', to: 'in_progress' },
      { from: 'in_progress', to: 'done', dod: { confirmed: 0, total: 1 } },
    ]);
  });

  it('a project without DoD leaves dodCheck null; dodConfirmed ids are then unknown', () => {
    const p = svc.projects.update(svc.projects.create({ name: 'demo' }).id, { definitionOfDone: [] });
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    expect(() => svc.tasks.update(t.id, { status: 'done', dodConfirmed: ['x'] })).toThrow(/Unknown DoD item ids: x/);
    const done = svc.tasks.update(t.id, { status: 'done', dodConfirmed: [] });
    expect(done.dodCheck).toBeNull();
    expect(dodActivity(t.id)).toEqual([['task.status_changed', { from: 'todo', to: 'done' }]]);
    // A done task without a snapshot takes one when confirmations arrive after the DoD was defined.
    const p2 = svc.projects.update(p.id, { definitionOfDone: ['Tests pass'] });
    const late = svc.tasks.update(t.id, { dodConfirmed: [p2.definitionOfDone[0]!.id] });
    expect(late.dodCheck?.items).toEqual([{ ...p2.definitionOfDone[0], confirmed: true }]);
  });

  it('the snapshot is unaffected by later DoD edits; confirmations validate against the snapshot', () => {
    const p = withDod(['Tests pass', 'Docs updated']);
    const [tests, docs] = p.definitionOfDone;
    const t = svc.tasks.create({ projectId: p.id, title: 'x' });
    const done = svc.tasks.update(t.id, { status: 'done' });
    const edited = svc.projects.update(p.id, { definitionOfDone: ['Tests pass', 'Changelog'] });
    expect(svc.tasks.get(t.id)!.dodCheck).toEqual(done.dodCheck);
    expect(() => svc.tasks.update(t.id, { dodConfirmed: [edited.definitionOfDone[1]!.id] })).toThrow(ConflictError);
    const after = svc.tasks.update(t.id, { dodConfirmed: [tests!.id, docs!.id] });
    expect(after.dodCheck?.items.map((i) => [i.text, i.confirmed])).toEqual([
      ['Tests pass', true],
      ['Docs updated', true],
    ]);
  });

  it('a task created as done gets an unconfirmed snapshot; register_agent returns definitionOfDone', () => {
    const p = withDod(['Tests pass']);
    const t = svc.tasks.create({ projectId: p.id, title: 'x', status: 'done' });
    expect(t.dodCheck?.items).toEqual([{ ...p.definitionOfDone[0], confirmed: false }]);
    expect(svc.agents.register({ name: 'alice', project: 'demo' }).definitionOfDone).toEqual(p.definitionOfDone);
    expect(register('bob', 'other').definitionOfDone.map((i) => i.text)).toEqual([...DEFAULT_DEFINITION_OF_DONE]);
  });
});

describe('task list filters', () => {
  const titles = (projectId: string, filter: Parameters<Services['tasks']['list']>[1]) =>
    svc.tasks.list(projectId, filter).map((t) => t.title);

  it('tasks.list filters by status list', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'A' });
    svc.tasks.create({ projectId: p.id, title: 'B', status: 'blocked' });
    svc.tasks.create({ projectId: p.id, title: 'C', status: 'done' });
    expect(titles(p.id, { status: ['todo', 'blocked'] })).toEqual(['A', 'B']);
    expect(titles(p.id, { status: ['done'] })).toEqual(['C']);
    expect(titles(p.id, {})).toEqual(['A', 'B', 'C']);
  });

  it('tasks.list q matches title, description, notes case-insensitively', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'Fix LOGIN page' });
    svc.tasks.create({ projectId: p.id, title: 'Other', description: 'about the Login flow' });
    const n = svc.tasks.create({ projectId: p.id, title: 'Third' });
    svc.tasks.update(n.id, { notes: 'touches login.ts' });
    svc.tasks.create({ projectId: p.id, title: 'Unrelated' });
    expect(titles(p.id, { q: 'login' })).toEqual(['Fix LOGIN page', 'Other', 'Third']);
    expect(titles(p.id, { q: 'nothing-like-this' })).toEqual([]);
  });

  it('tasks.list q matches subtask title/notes and returns unfiltered subtaskCounts', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({
      projectId: p.id,
      title: 'Parent',
      subtasks: ['write migration', 'other step', 'third'],
    });
    svc.subtasks.update(t.subtasks[1]!.id, { status: 'done', notes: 'see zebra.md' });
    svc.tasks.create({ projectId: p.id, title: 'Sibling', subtasks: ['unrelated'] });
    const [byTitle] = svc.tasks.list(p.id, { q: 'MIGRATION' });
    expect(byTitle?.title).toBe('Parent');
    expect(byTitle?.subtaskCounts).toEqual({ total: 3, todo: 2, in_progress: 0, done: 1, blocked: 0 });
    expect(titles(p.id, { q: 'zebra' })).toEqual(['Parent']);
  });

  it('tasks.list q ANDs multiple terms', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'alpha beta' });
    svc.tasks.create({ projectId: p.id, title: 'alpha', subtasks: ['gamma'] });
    svc.tasks.create({ projectId: p.id, title: 'beta' });
    expect(titles(p.id, { q: 'alpha beta' })).toEqual(['alpha beta']);
    expect(titles(p.id, { q: '  gamma   ALPHA ' })).toEqual(['alpha']);
    expect(titles(p.id, { q: 'alpha' })).toEqual(['alpha beta', 'alpha']);
  });

  it('tasks.list q treats % _ and backslash literally', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: '100% done' });
    svc.tasks.create({ projectId: p.id, title: '1000 done' });
    svc.tasks.create({ projectId: p.id, title: 'snake_case' });
    svc.tasks.create({ projectId: p.id, title: 'snakeXcase' });
    svc.tasks.create({ projectId: p.id, title: 'C:\temp' });
    svc.tasks.create({ projectId: p.id, title: 'it\'s "quoted"' });
    expect(titles(p.id, { q: '0%' })).toEqual(['100% done']);
    expect(titles(p.id, { q: 'e_c' })).toEqual(['snake_case']);
    expect(titles(p.id, { q: ':\t' })).toEqual(['C:\temp']);
    expect(titles(p.id, { q: '\'s "quoted' })).toEqual(['it\'s "quoted"']);
    expect(titles(p.id, { q: '%' })).toEqual(['100% done']);
  });

  it('tasks.list agent filter: agentId and none (unassigned)', () => {
    const { project, agent } = register();
    const { agent: bob } = register('bob');
    svc.tasks.create({ projectId: project.id, title: 'mine', agentId: agent.id });
    const t = svc.tasks.create({ projectId: project.id, title: 'bobs' });
    svc.tasks.update(t.id, { assignedAgentId: bob.id });
    svc.tasks.create({ projectId: project.id, title: 'free' });
    expect(titles(project.id, { agent: agent.id })).toEqual(['mine']);
    expect(titles(project.id, { agent: bob.id })).toEqual(['bobs']);
    expect(titles(project.id, { agent: 'none' })).toEqual(['free']);
    expect(titles(project.id, { agent: 'unknown-agent' })).toEqual([]);
  });

  it('tasks.list updatedFrom/updatedTo bounds are inclusive', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = svc.projects.create({ name: 'demo' });
    vi.setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
    svc.tasks.create({ projectId: p.id, title: 'jan1' });
    vi.setSystemTime(new Date('2026-01-02T10:00:00.000Z'));
    svc.tasks.create({ projectId: p.id, title: 'jan2' });
    vi.setSystemTime(new Date('2026-01-03T10:00:00.000Z'));
    svc.tasks.create({ projectId: p.id, title: 'jan3' });
    expect(titles(p.id, { updatedFrom: '2026-01-02T10:00:00.000Z' })).toEqual(['jan2', 'jan3']);
    expect(titles(p.id, { updatedTo: '2026-01-02T10:00:00.000Z' })).toEqual(['jan1', 'jan2']);
    expect(titles(p.id, { updatedFrom: '2026-01-02T10:00:00.000Z', updatedTo: '2026-01-02T10:00:00.000Z' })).toEqual([
      'jan2',
    ]);
    expect(titles(p.id, { updatedFrom: '2026-01-04T00:00:00.000Z' })).toEqual([]);
  });

  it('tasks.list combines filters; order stays position,createdAt', () => {
    const { project, agent } = register();
    svc.tasks.create({ projectId: project.id, title: 'api one', agentId: agent.id });
    svc.tasks.create({ projectId: project.id, title: 'api two' });
    svc.tasks.create({ projectId: project.id, title: 'api three', agentId: agent.id, status: 'blocked' });
    svc.tasks.create({ projectId: project.id, title: 'web four', agentId: agent.id });
    svc.tasks.create({ projectId: project.id, title: 'api five', agentId: agent.id });
    expect(titles(project.id, { q: 'api', agent: agent.id, status: ['todo', 'blocked'] })).toEqual([
      'api one',
      'api three',
      'api five',
    ]);
  });

  it('tasks.list throws NotFoundError for unknown project', () => {
    expect(() => svc.tasks.list('nope')).toThrow(NotFoundError);
    expect(() => svc.tasks.list('nope', { q: 'x' })).toThrow(NotFoundError);
  });
});

describe('archiving', () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** Sets a task's updatedAt to `days` days ago (bypassing the services). */
  const age = (taskId: string, days: number) =>
    sqlite
      .prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - days * DAY).toISOString(), taskId);
  const types = (taskId: string) => svc.activity.listForTask(taskId, 50).map((a) => a.type);

  it('update archived:true archives a done task, records task.archived, emits task.changed', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T', status: 'done' });
    events = [];
    const d = svc.tasks.update(t.id, { archived: true });
    expect(d.archivedAt).not.toBeNull();
    expect(svc.activity.listForTask(t.id, 1)[0]).toMatchObject({
      type: 'task.archived',
      payload: { auto: false },
      agentId: null,
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: p.id, taskId: t.id, status: 'done' });
    expect(events).toContainEqual({ type: 'activity.added', projectId: p.id, taskId: t.id });
    // Same value again: no-op.
    const before = types(t.id).length;
    svc.tasks.update(t.id, { archived: true });
    expect(types(t.id)).toHaveLength(before);
  });

  it('update archived:true on a non-done task throws ConflictError and writes nothing', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T' });
    const before = types(t.id);
    expect(() => svc.tasks.update(t.id, { archived: true, title: 'renamed' })).toThrow(
      'Only done tasks can be archived (status: todo)',
    );
    expect(() => svc.tasks.update(t.id, { archived: true })).toThrow(ConflictError);
    expect(svc.tasks.get(t.id)).toMatchObject({ title: 'T', archivedAt: null });
    expect(types(t.id)).toEqual(before);
  });

  it('status + archived in one call: done+archive ok, todo+archive conflicts', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', status: 'in_progress' });
    const d = svc.tasks.update(a.id, { status: 'done', archived: true });
    expect(d).toMatchObject({ status: 'done' });
    expect(d.archivedAt).not.toBeNull();
    expect(types(a.id)).toEqual(expect.arrayContaining(['task.archived', 'task.status_changed']));
    expect(() => svc.tasks.update(a.id, { status: 'todo', archived: true })).toThrow(ConflictError);
    expect(svc.tasks.get(a.id)).toMatchObject({ status: 'done' });
    expect(svc.tasks.get(a.id)!.archivedAt).not.toBeNull();
  });

  it('reopening an archived task unarchives it with reason reopened', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T', status: 'done' });
    svc.tasks.update(t.id, { archived: true });
    const d = svc.tasks.update(t.id, { status: 'in_progress' });
    expect(d).toMatchObject({ status: 'in_progress', archivedAt: null });
    expect(svc.activity.listForTask(t.id, 1)[0]).toMatchObject({
      type: 'task.unarchived',
      payload: { reason: 'reopened' },
    });
  });

  it('archived:false unarchives (manual) and bumps updatedAt; repeated value is a no-op', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T', status: 'done' });
    svc.tasks.update(t.id, { archived: true });
    age(t.id, 30);
    const d = svc.tasks.update(t.id, { archived: false });
    expect(d).toMatchObject({ status: 'done', archivedAt: null });
    expect(Date.now() - Date.parse(d.updatedAt)).toBeLessThan(DAY);
    expect(svc.activity.listForTask(t.id, 1)[0]).toMatchObject({
      type: 'task.unarchived',
      payload: { reason: 'manual' },
    });
    const before = types(t.id).length;
    svc.tasks.update(t.id, { archived: false });
    expect(types(t.id)).toHaveLength(before);
    // Not re-archived by the next sweep: it was just touched.
    expect(svc.tasks.archiveDone({ olderThanDays: 14 })).toEqual({ archived: 0 });
  });

  it('subtask changes and notes on an archived task keep it archived', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T', status: 'done', subtasks: ['s'] });
    svc.tasks.update(t.id, { archived: true });
    svc.subtasks.update(t.subtasks[0]!.id, { status: 'done' });
    svc.tasks.addNote(t.id, { text: 'late note' });
    expect(svc.tasks.get(t.id)!.archivedAt).not.toBeNull();
  });

  it('list excludes archived by default; includeArchived returns them', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'Open' });
    const done = svc.tasks.create({ projectId: p.id, title: 'Done', status: 'done' });
    svc.tasks.update(done.id, { archived: true });
    expect(svc.tasks.list(p.id).map((t) => t.title)).toEqual(['Open']);
    expect(svc.tasks.list(p.id, { status: ['done'] })).toEqual([]);
    expect(svc.tasks.list(p.id, { includeArchived: true }).map((t) => t.title)).toEqual(['Open', 'Done']);
    expect(svc.tasks.list(p.id, { includeArchived: true, status: ['done'] })[0]!.archivedAt).not.toBeNull();
    // The detail stays reachable.
    expect(svc.tasks.get(done.id)).toMatchObject({ title: 'Done' });
  });

  it('register claimableTasks never contain archived tasks', () => {
    const p = svc.projects.create({ name: 'demo' });
    const done = svc.tasks.create({ projectId: p.id, title: 'Done', status: 'done' });
    svc.tasks.update(done.id, { archived: true });
    svc.tasks.create({ projectId: p.id, title: 'Open' });
    const r = register('alice', 'demo');
    expect(r.claimableTasks.map((t) => t.title)).toEqual(['Open']);
    expect(r.otherOpenCount).toBe(0);
  });

  it('projects.list taskCounts exclude archived and report archivedCount', () => {
    const p = svc.projects.create({ name: 'demo' });
    svc.tasks.create({ projectId: p.id, title: 'Open' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A', status: 'done' });
    svc.tasks.create({ projectId: p.id, title: 'B', status: 'done' });
    svc.tasks.update(a.id, { archived: true });
    svc.projects.create({ name: 'empty' });
    const list = svc.projects.list();
    expect(list.find((x) => x.id === p.id)).toMatchObject({
      taskCounts: { total: 2, todo: 1, in_progress: 0, done: 1, blocked: 0 },
      archivedCount: 1,
    });
    expect(list.find((x) => x.name === 'empty')).toMatchObject({ archivedCount: 0 });
  });

  it('archiveDone archives only done tasks older than N days, per project or global', () => {
    const p = svc.projects.create({ name: 'demo' });
    const q = svc.projects.create({ name: 'other' });
    const old = svc.tasks.create({ projectId: p.id, title: 'old', status: 'done' });
    const fresh = svc.tasks.create({ projectId: p.id, title: 'fresh', status: 'done' });
    const oldOpen = svc.tasks.create({ projectId: p.id, title: 'old open' });
    const otherOld = svc.tasks.create({ projectId: q.id, title: 'other old', status: 'done' });
    age(old.id, 20);
    age(oldOpen.id, 20);
    age(otherOld.id, 20);
    expect(svc.tasks.archiveDone({ projectId: p.id, olderThanDays: 14 })).toEqual({ archived: 1 });
    expect(svc.tasks.get(old.id)!.archivedAt).not.toBeNull();
    expect(svc.tasks.get(fresh.id)!.archivedAt).toBeNull();
    expect(svc.tasks.get(oldOpen.id)!.archivedAt).toBeNull();
    expect(svc.tasks.get(otherOld.id)!.archivedAt).toBeNull();
    expect(svc.activity.listForTask(old.id, 1)[0]).toMatchObject({
      type: 'task.archived',
      payload: { auto: false, olderThanDays: 14 },
    });
    // Global (the sweeper): auto flag, actor null.
    expect(svc.tasks.archiveDone({ olderThanDays: 14, auto: true })).toEqual({ archived: 1 });
    expect(svc.activity.listForTask(otherOld.id, 1)[0]).toMatchObject({
      type: 'task.archived',
      agentId: null,
      payload: { auto: true, olderThanDays: 14 },
    });
    // 0 days = every done task.
    expect(svc.tasks.archiveDone({ projectId: p.id, olderThanDays: 0 })).toEqual({ archived: 1 });
    expect(svc.tasks.get(fresh.id)!.archivedAt).not.toBeNull();
    expect(svc.tasks.archiveDone({ olderThanDays: 0 })).toEqual({ archived: 0 });
  });

  it('archiveDone emits one task.changed + one activity.added per project and N task.archived rows', () => {
    const p = svc.projects.create({ name: 'demo' });
    const ids = [1, 2, 3].map((i) => svc.tasks.create({ projectId: p.id, title: `T${i}`, status: 'done' }).id);
    const agent = register('alice', 'demo');
    events = [];
    expect(svc.tasks.archiveDone({ projectId: p.id, olderThanDays: 0 }, { agentId: agent.agent.id })).toEqual({
      archived: 3,
    });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([{ type: 'task.changed', projectId: p.id }]);
    expect(events.filter((e) => e.type === 'activity.added')).toEqual([{ type: 'activity.added', projectId: p.id }]);
    const rows = svc.activity.listForProject(p.id, 50).filter((a) => a.type === 'task.archived');
    expect(rows.map((r) => r.taskId).sort()).toEqual([...ids].sort());
    expect(rows.map((r) => r.agentName)).toEqual(['alice', 'alice', 'alice']);
  });

  it('archiveDone works through more than one chunk', () => {
    const p = svc.projects.create({ name: 'demo' });
    const n = 503;
    const ts = new Date(Date.now() - 30 * DAY).toISOString();
    const insert = sqlite.prepare(
      "INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, ?, ?)",
    );
    for (let i = 0; i < n; i++) insert.run(`bulk${i}`, p.id, `T${i}`, i, ts, ts);
    expect(svc.tasks.archiveDone({ olderThanDays: 14, auto: true })).toEqual({ archived: n });
    expect(svc.projects.list().find((x) => x.id === p.id)).toMatchObject({
      archivedCount: n,
      taskCounts: { total: 0 },
    });
  });

  it('archiveDone on unknown project throws NotFoundError', () => {
    expect(() => svc.tasks.archiveDone({ projectId: 'nope', olderThanDays: 0 })).toThrow(NotFoundError);
  });

  it('UpdateTaskInput accepts archived', () => {
    expect(UpdateTaskInput.parse({ archived: false })).toEqual({ archived: false });
  });
});

describe('tasks.move', () => {
  const setup = (n = 3) => {
    const p = svc.projects.create({ name: 'demo' });
    const ts = Array.from({ length: n }, (_, i) => svc.tasks.create({ projectId: p.id, title: `t${i + 1}` }));
    return { p, ts };
  };
  const order = (projectId: string) => svc.tasks.list(projectId, { includeArchived: true }).map((t) => t.title);
  const positions = (projectId: string) => svc.tasks.list(projectId, { includeArchived: true }).map((t) => t.position);
  const setPos = (id: string, pos: number) => sqlite.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(pos, id);

  it('reorders before beforeId and renumbers positions to 1..n', () => {
    const { p, ts } = setup(4);
    const d = svc.tasks.move(ts[3].id, { beforeId: ts[1].id });
    expect(d.id).toBe(ts[3].id);
    expect(order(p.id)).toEqual(['t1', 't4', 't2', 't3']);
    expect(positions(p.id)).toEqual([1, 2, 3, 4]);
  });

  it('beforeId null / omitted moves to the end', () => {
    const { p, ts } = setup();
    svc.tasks.move(ts[0].id, { beforeId: null });
    expect(order(p.id)).toEqual(['t2', 't3', 't1']);
    svc.tasks.move(ts[1].id, {});
    expect(order(p.id)).toEqual(['t3', 't1', 't2']);
  });

  it('normalises duplicate / gapped legacy positions', () => {
    const { p, ts } = setup(3);
    setPos(ts[0].id, 5);
    setPos(ts[1].id, 5);
    setPos(ts[2].id, 9);
    svc.tasks.move(ts[2].id, { beforeId: ts[1].id });
    expect(order(p.id)).toEqual(['t1', 't3', 't2']);
    expect(positions(p.id)).toEqual([1, 2, 3]);
  });

  it('a no-op move records no activity, emits no events, keeps updatedAt', () => {
    const { ts } = setup();
    const before = svc.tasks.get(ts[1].id)!;
    const activityBefore = svc.activity.listForTask(ts[1].id, 50).length;
    events.length = 0;
    svc.tasks.move(ts[1].id, { beforeId: ts[2].id });
    svc.tasks.move(ts[2].id, { beforeId: null });
    expect(events).toEqual([]);
    expect(svc.activity.listForTask(ts[1].id, 50)).toHaveLength(activityBefore);
    expect(svc.tasks.get(ts[1].id)!.updatedAt).toBe(before.updatedAt);
  });

  it('records task.updated {changed:[position], from, to} and emits task.changed once', () => {
    const { p, ts } = setup();
    events.length = 0;
    svc.tasks.move(ts[0].id, { beforeId: null });
    expect(svc.activity.listForTask(ts[0].id, 1)[0]).toMatchObject({
      type: 'task.updated',
      agentId: null,
      payload: { changed: ['position'], from: 1, to: 3 },
    });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: p.id, taskId: ts[0].id, status: 'todo' },
    ]);
    // Renumbered siblings get no activity.
    expect(svc.activity.listForTask(ts[1].id, 50).map((a) => a.type)).toEqual(['task.created']);
  });

  it('throws NotFoundError for an unknown task; stale beforeId (unknown, self, other project) appends at end', () => {
    const { p, ts } = setup();
    const other = svc.projects.create({ name: 'other' });
    const foreign = svc.tasks.create({ projectId: other.id, title: 'f' });
    expect(() => svc.tasks.move('nope', {})).toThrow(NotFoundError);
    svc.tasks.move(ts[0].id, { beforeId: 'missing' });
    expect(order(p.id)).toEqual(['t2', 't3', 't1']);
    svc.tasks.move(ts[1].id, { beforeId: ts[1].id });
    expect(order(p.id)).toEqual(['t3', 't1', 't2']);
    svc.tasks.move(ts[2].id, { beforeId: foreign.id });
    expect(order(p.id)).toEqual(['t1', 't2', 't3']);
    expect(order(other.id)).toEqual(['f']);
  });

  it("does not change status, subtasks or other rows' updatedAt", () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'a', subtasks: ['s'] });
    const b = svc.tasks.create({ projectId: p.id, title: 'b', status: 'blocked' });
    const aBefore = svc.tasks.get(a.id)!;
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    const moved = svc.tasks.move(b.id, { beforeId: a.id });
    expect(moved.status).toBe('blocked');
    expect(moved.updatedAt > aBefore.updatedAt).toBe(true);
    const aAfter = svc.tasks.get(a.id)!;
    expect(aAfter).toMatchObject({ status: 'todo', updatedAt: aBefore.updatedAt, position: 2 });
    expect(aAfter.subtasks.map((s) => s.status)).toEqual(['todo']);
  });

  it('with an actor attributes the activity', () => {
    const { agent, project } = register();
    const a = svc.tasks.create({ projectId: project.id, title: 'a' });
    svc.tasks.create({ projectId: project.id, title: 'b' });
    svc.tasks.move(a.id, {}, { agentId: agent.id });
    expect(svc.activity.listForTask(a.id, 1)[0]).toMatchObject({ type: 'task.updated', agentId: agent.id });
  });

  it('status: moves into another status before beforeId and logs one task.status_changed with position folded in', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'a' });
    svc.tasks.create({ projectId: p.id, title: 'b', status: 'done' });
    const c = svc.tasks.create({ projectId: p.id, title: 'c', status: 'done' });
    events.length = 0;
    const d = svc.tasks.move(a.id, { status: 'done', beforeId: c.id });
    expect(d.status).toBe('done');
    expect(order(p.id)).toEqual(['b', 'a', 'c']);
    const rows = svc.activity.listForTask(a.id, 50).filter((r) => r.type !== 'task.created');
    expect(rows.map((r) => r.type)).toEqual(['task.status_changed']);
    expect(rows[0].payload).toMatchObject({ from: 'todo', to: 'done', position: { from: 1, to: 2 } });
    expect(events.filter((e) => e.type === 'task.changed' && e.taskId === a.id)).toHaveLength(1);
  });

  it('status: beforeId in another status, or omitted, appends after the last task of that status', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'a', status: 'done' });
    const b = svc.tasks.create({ projectId: p.id, title: 'b' });
    const c = svc.tasks.create({ projectId: p.id, title: 'c', status: 'done' });
    const e = svc.tasks.create({ projectId: p.id, title: 'e' });
    svc.tasks.move(e.id, { status: 'done', beforeId: b.id });
    expect(order(p.id)).toEqual(['a', 'b', 'c', 'e']);
    // No blocked task yet: end of the whole list.
    svc.tasks.move(c.id, { status: 'blocked' });
    expect(order(p.id)).toEqual(['a', 'b', 'e', 'c']);
    svc.tasks.move(a.id, { status: 'todo' });
    expect(order(p.id)).toEqual(['b', 'a', 'e', 'c']);
  });

  it('status equal to the current one reorders within that status', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'a' });
    svc.tasks.create({ projectId: p.id, title: 'x', status: 'done' });
    svc.tasks.create({ projectId: p.id, title: 'b' });
    svc.tasks.move(a.id, { status: 'todo' });
    expect(order(p.id)).toEqual(['x', 'b', 'a']);
    expect(svc.activity.listForTask(a.id, 1)[0]).toMatchObject({
      type: 'task.updated',
      payload: { changed: ['position'] },
    });
  });

  it('status: goes through the update rules (DoD snapshot, question cancel, unarchive, readiness)', () => {
    const { agent, project } = register();
    svc.projects.update(project.id, { definitionOfDone: ['tests pass'] });
    const t = svc.tasks.create({ projectId: project.id, title: 't' });
    svc.questions.ask(t.id, { question: 'ok?' }, { agentId: agent.id });
    const done = svc.tasks.move(t.id, { status: 'done' });
    expect(done.dodCheck?.items.map((i) => i.confirmed)).toEqual([false]);
    expect(svc.questions.listForTask(t.id).map((q) => q.status)).toEqual(['cancelled']);

    svc.tasks.update(t.id, { archived: true });
    const reopened = svc.tasks.move(t.id, { status: 'todo' });
    expect(reopened).toMatchObject({ status: 'todo', archivedAt: null, dodCheck: null });
    expect(svc.activity.listForTask(t.id, 1)[0]).toMatchObject({
      type: 'task.unarchived',
      payload: { reason: 'reopened' },
    });

    const pre = svc.tasks.create({ projectId: project.id, title: 'pre' });
    const dep = svc.tasks.create({ projectId: project.id, title: 'dep', blockedBy: [pre.id] });
    const positionsBefore = positions(project.id);
    expect(() => svc.tasks.move(dep.id, { status: 'in_progress', beforeId: t.id }, { agentId: agent.id })).toThrow(
      ConflictError,
    );
    expect(svc.tasks.get(dep.id)).toMatchObject({ status: 'todo' });
    expect(positions(project.id)).toEqual(positionsBefore);
  });

  it('archived rows keep their relative slot and are renumbered with the rest', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'a' });
    const x = svc.tasks.create({ projectId: p.id, title: 'x', status: 'done' });
    svc.tasks.create({ projectId: p.id, title: 'b' });
    svc.tasks.update(x.id, { archived: true });
    svc.tasks.move(a.id, {});
    expect(order(p.id)).toEqual(['x', 'b', 'a']);
    expect(positions(p.id)).toEqual([1, 2, 3]);
    expect(svc.tasks.get(x.id)!.archivedAt).not.toBeNull();
    expect(svc.tasks.list(p.id).map((t) => t.title)).toEqual(['b', 'a']);
  });
});

describe('subtasks.move', () => {
  const setup = (titles = ['s1', 's2', 's3']) => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 't', subtasks: titles });
    const subs = svc.tasks.get(t.id)!.subtasks;
    return { p, t, subs };
  };
  const order = (taskId: string) => svc.tasks.get(taskId)!.subtasks.map((s) => s.title);
  const positions = (taskId: string) => svc.tasks.get(taskId)!.subtasks.map((s) => s.position);

  it('reorders within the task, renumbers, records subtask.updated and emits subtask.changed', () => {
    const { p, t, subs } = setup();
    events.length = 0;
    const moved = svc.subtasks.move(subs[2].id, { beforeId: subs[0].id });
    expect(moved).toMatchObject({ id: subs[2].id, position: 1 });
    expect(order(t.id)).toEqual(['s3', 's1', 's2']);
    expect(positions(t.id)).toEqual([1, 2, 3]);
    expect(svc.activity.listForTask(t.id, 1)[0]).toMatchObject({
      type: 'subtask.updated',
      subtaskId: subs[2].id,
      payload: { changed: ['position'], from: 3, to: 1 },
    });
    expect(events).toContainEqual({ type: 'subtask.changed', projectId: p.id, taskId: t.id, subtaskId: subs[2].id });
  });

  it('does not promote a todo parent or change any status', () => {
    const { t, subs } = setup();
    svc.subtasks.move(subs[0].id, {});
    const d = svc.tasks.get(t.id)!;
    expect(d.status).toBe('todo');
    expect(d.subtasks.map((s) => s.status)).toEqual(['todo', 'todo', 'todo']);
  });

  it('no-op writes nothing and emits nothing', () => {
    const { t, subs } = setup();
    const n = svc.activity.listForTask(t.id, 50).length;
    events.length = 0;
    svc.subtasks.move(subs[2].id, { beforeId: null });
    svc.subtasks.move(subs[0].id, { beforeId: subs[1].id });
    expect(events).toEqual([]);
    expect(svc.activity.listForTask(t.id, 50)).toHaveLength(n);
  });

  it('NotFoundError for an unknown subtask; stale beforeId (unknown, self, other task) appends at end', () => {
    const { p, t, subs } = setup();
    const other = svc.tasks.create({ projectId: p.id, title: 'o', subtasks: ['x'] });
    const foreign = svc.tasks.get(other.id)!.subtasks[0];
    expect(() => svc.subtasks.move('nope', {})).toThrow(NotFoundError);
    svc.subtasks.move(subs[0].id, { beforeId: 'missing' });
    expect(order(t.id)).toEqual(['s2', 's3', 's1']);
    svc.subtasks.move(subs[1].id, { beforeId: subs[1].id });
    expect(order(t.id)).toEqual(['s3', 's1', 's2']);
    svc.subtasks.move(subs[2].id, { beforeId: foreign.id });
    expect(order(t.id)).toEqual(['s1', 's2', 's3']);
    expect(order(other.id)).toEqual(['x']);
  });

  it('read order is deterministic with duplicate positions; a move normalises; add appends after', () => {
    const { t, subs } = setup();
    sqlite.prepare('UPDATE subtasks SET position = 7 WHERE task_id = ?').run(t.id);
    // Same createdAt for all three (created in one call): the id breaks the tie.
    const tied = svc.tasks.get(t.id)!.subtasks.map((s) => s.id);
    expect(tied).toEqual(subs.map((s) => s.id).sort());
    svc.subtasks.move(tied[0], {});
    expect(positions(t.id)).toEqual([1, 2, 3]);
    svc.subtasks.add(t.id, { titles: ['s4'] });
    expect(order(t.id).at(-1)).toBe('s4');
    expect(positions(t.id)).toEqual([1, 2, 3, 4]);
  });
});

describe('overview', () => {
  const MIN = 60_000;
  const at = (iso: string) => vi.setSystemTime(new Date(iso));
  const lastSeen = (agentId: string, minutesAgo: number) =>
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - minutesAgo * MIN).toISOString(), agentId);

  /** Two projects with one agent each and tasks in every status. */
  const setup = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-01-01T00:00:00Z');
    const a = register('alice', 'alpha');
    const b = register('bob', 'beta');
    const pa = a.project.id;
    const pb = b.project.id;
    at('2026-01-01T00:00:01Z');
    const ip1 = svc.tasks.create({
      projectId: pa,
      title: 'ip1',
      status: 'in_progress',
      agentId: a.agent.id,
      description: 'd',
      subtasks: ['s'],
    });
    at('2026-01-01T00:00:02Z');
    const blocked = svc.tasks.create({ projectId: pb, title: 'blocked', status: 'blocked' });
    at('2026-01-01T00:00:03Z');
    const ip2 = svc.tasks.create({ projectId: pb, title: 'ip2', status: 'in_progress', agentId: b.agent.id });
    const todo = svc.tasks.create({ projectId: pa, title: 'todo' });
    const done = svc.tasks.create({ projectId: pa, title: 'done', status: 'done' });
    const archived = svc.tasks.create({ projectId: pa, title: 'archived', status: 'done' });
    svc.tasks.update(archived.id, { archived: true });
    at('2026-01-01T00:00:04Z');
    svc.tasks.addNote(ip1.id, { text: 'note' });
    at('2026-01-01T00:00:30Z');
    events.length = 0;
    return { a: a.agent, b: b.agent, pa, pb, ip1, ip2, blocked, todo, done, archived };
  };

  it('returns in_progress, blocked and open-question tasks across projects, needs-input first, then blocked', () => {
    const { pa, ip1, ip2, blocked, todo } = setup();
    const q = svc.questions.ask(todo.id, { question: 'Which?' });
    const o = svc.overview.get();
    expect(OverviewSchema.parse(o)).toEqual(o);
    expect(o.tasks.map((t) => t.title)).toEqual(['todo', 'blocked', 'ip1', 'ip2']);
    // Inside a group: updatedAt desc (ip1 got a note later than ip2 was created).
    expect(o.tasks.map((t) => t.id)).toEqual([todo.id, blocked.id, ip1.id, ip2.id]);
    expect(o.tasks[0]).toMatchObject({ projectId: pa, projectName: 'alpha', status: 'todo', openQuestions: 1 });
    svc.questions.cancel(q.id);
    expect(svc.overview.get().tasks.map((t) => t.title)).toEqual(['blocked', 'ip1', 'ip2']);
  });

  it('includes projectName, assignedAgent, counts and orphaned; omits description and notes', () => {
    const { a, ip1 } = setup();
    const t = svc.overview.get().tasks.find((x) => x.id === ip1.id)!;
    expect(t).toMatchObject({
      projectName: 'alpha',
      assignedAgentId: a.id,
      assignedAgent: { id: a.id, name: 'alice' },
      subtaskCounts: { total: 1, todo: 1 },
      orphaned: false,
      openQuestions: 0,
    });
    expect(t).not.toHaveProperty('description');
    expect(t).not.toHaveProperty('notes');
    expect(t).not.toHaveProperty('summary');
    expect(t).not.toHaveProperty('files');
  });

  it('lists live agents plus the (idle or stale) assignees of overview tasks, newest-seen first', () => {
    const { a, b, ip2 } = setup();
    register('carol', 'alpha');
    const live = svc.overview.get().agents;
    expect(live[0]).toMatchObject({ name: 'carol', projectName: 'alpha' });
    expect(
      live
        .map((x) => [x.name, x.projectName])
        .slice(1)
        .sort(),
    ).toEqual([
      ['alice', 'alpha'],
      ['bob', 'beta'],
    ]);
    expect(live.map((x) => x.lastSeenAt)).toEqual(
      live
        .map((x) => x.lastSeenAt)
        .sort()
        .reverse(),
    );
    // Past the live window: carol holds nothing and drops out; alice and bob stay as assignees.
    vi.setSystemTime(Date.now() + 3 * MIN);
    expect(
      svc.overview
        .get()
        .agents.map((x) => x.name)
        .sort(),
    ).toEqual(['alice', 'bob']);
    // Stale sweep: bob's task is orphaned and bob carries staleAt.
    lastSeen(b.id, 20);
    svc.agents.sweepStale(15 * MIN);
    const o = svc.overview.get();
    expect(o.agents.find((x) => x.id === b.id)?.staleAt).not.toBeNull();
    expect(o.tasks.find((x) => x.id === ip2.id)?.orphaned).toBe(true);
    // Unassigning alice's task drops her too.
    svc.tasks.update(o.tasks.find((x) => x.assignedAgentId === a.id)!.id, { assignedAgentId: null });
    expect(svc.overview.get().agents.map((x) => x.name)).toEqual(['bob']);
  });

  it('reflects status changes and deletes', () => {
    const { ip1, blocked, todo } = setup();
    svc.tasks.update(ip1.id, { status: 'done' });
    svc.tasks.delete(blocked.id);
    svc.tasks.update(todo.id, { status: 'blocked' });
    expect(svc.overview.get().tasks.map((t) => t.title)).toEqual(['todo', 'ip2']);
  });

  it('get() writes no activity and emits no events', () => {
    const { pa, pb } = setup();
    const before = [svc.activity.listForProject(pa, 100).length, svc.activity.listForProject(pb, 100).length];
    svc.overview.get();
    expect([svc.activity.listForProject(pa, 100).length, svc.activity.listForProject(pb, 100).length]).toEqual(before);
    expect(events).toEqual([]);
  });

  it('is empty for an empty database', () => {
    const o = svc.overview.get();
    expect(o).toMatchObject({ atRiskMilestones: [], agents: [], tasks: [] });
    expect(o.throughput).toHaveLength(8);
    expect(o.throughput.every((w) => w.created === 0 && w.completed === 0)).toBe(true);
  });
});

describe('activity.added hints (desktop notifications)', () => {
  const added = () => events.filter((e) => e.type === 'activity.added');
  const hinted = () => added().filter((e) => e.activity);
  const rowOf = (projectId: string, type: string) =>
    svc.activity.listForProject(projectId, 100).find((a) => a.type === type)!;

  it('task.status_changed by an agent carries {id, type, from, status, title, agentName}', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Fix login' });
    events.length = 0;
    svc.tasks.update(t.id, { status: 'blocked' }, { agentId: agent.id });
    const row = rowOf(project.id, 'task.status_changed');
    const ev = added().find((e) => e.activity?.type === 'task.status_changed');
    expect(ev).toEqual({
      type: 'activity.added',
      projectId: project.id,
      taskId: t.id,
      activity: {
        id: row.id,
        type: 'task.status_changed',
        from: 'todo',
        status: 'blocked',
        title: 'Fix login',
        agentName: 'alice',
      },
    });
    expect(ServerEventSchema.parse(ev)).toEqual(ev);
  });

  it('subtask.status_changed hint has subtaskTitle and the event has subtaskId', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Task', subtasks: ['Step one'] });
    const sub = t.subtasks[0]!;
    events.length = 0;
    svc.subtasks.update(sub.id, { status: 'blocked' }, { agentId: agent.id });
    expect(added()).toContainEqual(
      expect.objectContaining({
        taskId: t.id,
        subtaskId: sub.id,
        activity: expect.objectContaining({
          type: 'subtask.status_changed',
          status: 'blocked',
          title: 'Task',
          subtaskTitle: 'Step one',
          agentName: 'alice',
        }),
      }),
    );
  });

  it('agent.registered hint has agentName and isNew (true only for the first registration), no taskId', () => {
    const first = register();
    const ev = hinted().find((e) => e.activity?.type === 'agent.registered');
    expect(ev).toEqual({
      type: 'activity.added',
      projectId: first.project.id,
      activity: { id: expect.any(String), type: 'agent.registered', agentName: 'alice', isNew: true },
    });
    events.length = 0;
    register();
    expect(hinted().map((e) => e.activity?.isNew)).toEqual([false]);
  });

  it('question.asked hint carries the clipped question text', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Q task' });
    events.length = 0;
    svc.questions.ask(t.id, { question: 'x'.repeat(300) }, { agentId: agent.id });
    const hint = hinted().find((e) => e.activity?.type === 'question.asked')?.activity;
    expect(hint).toMatchObject({ title: 'Q task', agentName: 'alice' });
    expect(hint?.question).toHaveLength(ACTIVITY_HINT_TEXT_MAX);
    expect(hint?.question?.endsWith('…')).toBe(true);
  });

  it('a UI-originated status change has agentName null', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    events.length = 0;
    svc.tasks.update(t.id, { status: 'done' });
    expect(hinted().map((e) => e.activity)).toEqual([expect.objectContaining({ status: 'done', agentName: null })]);
  });

  it('long titles are clipped to ACTIVITY_HINT_TEXT_MAX', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'y'.repeat(300) });
    svc.tasks.update(t.id, { status: 'blocked' }, { agentId: agent.id });
    expect(hinted().at(-1)?.activity?.title).toHaveLength(ACTIVITY_HINT_TEXT_MAX);
  });

  it('other activity types (task.updated, note.added) emit without a hint', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    events.length = 0;
    svc.tasks.update(t.id, { description: 'new' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'hello' }, { agentId: agent.id });
    expect(added().length).toBeGreaterThan(0);
    expect(hinted()).toEqual([]);
  });

  it('stale sweep: agent.stale and task.orphaned are hinted with the stale agent', () => {
    const { agent, project } = register();
    const t = svc.tasks.claim(svc.tasks.create({ projectId: project.id, title: 'Held' }).id, agent.id);
    sqlite
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60 * 60_000).toISOString(), agent.id);
    events.length = 0;
    svc.agents.sweepStale(15 * 60_000);
    expect(hinted().map((e) => [e.activity?.type, e.taskId, e.activity?.title, e.activity?.agentName])).toEqual([
      ['agent.stale', undefined, undefined, 'alice'],
      ['task.orphaned', t.id, 'Held', 'alice'],
    ]);
  });

  it('several status changes in one transaction are not deduped (the key has the activity id)', () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c'] });
    events.length = 0;
    svc.subtasks.sync(
      t.id,
      { items: ['a', 'b', 'c'].map((title) => ({ title, status: 'blocked' as const })) },
      { agentId: agent.id },
    );
    const statusHints = hinted().filter((e) => e.activity?.type === 'subtask.status_changed');
    expect(statusHints.map((e) => e.activity?.subtaskTitle)).toEqual(['a', 'b', 'c']);
    expect(new Set(statusHints.map((e) => e.activity?.id)).size).toBe(3);
  });

  it('a rolled-back transaction emits no hinted event; a committed one emits each', () => {
    const opened = openDb(':memory:');
    const localBus = new EventBus();
    const got: ServerEvent[] = [];
    localBus.subscribe((e) => got.push(e));
    const local = createServices(opened.db, localBus);
    const ctx = createContext(opened.db, localBus);
    const activity = createActivityService(ctx);
    const { project, agent } = local.agents.register({ name: 'alice', project: 'demo' });
    const t = local.tasks.create({ projectId: project.id, title: 'T' });
    const twoChanges = () => {
      const base = { projectId: project.id, taskId: t.id, agentId: agent.id, type: 'task.status_changed' as const };
      activity.record({ ...base, payload: { from: 'todo', to: 'blocked' } });
      activity.record({ ...base, payload: { from: 'blocked', to: 'done' } });
    };
    got.length = 0;
    expect(() =>
      ctx.mutate(() => {
        twoChanges();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(got).toEqual([]);
    ctx.mutate(twoChanges);
    expect(got.map((e) => e.activity?.status)).toEqual(['blocked', 'done']);
    opened.sqlite.close();
  });
});

describe('note versions', () => {
  const countVersions = () => sqlite.prepare('SELECT COUNT(*) FROM note_versions').pluck().get();

  it('replacing task notes stores previous text and actor', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: 'first' });
    svc.tasks.update(t.id, { notes: 'second' }, { agentId: agent.id });
    const versions = svc.noteVersions.list(t.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      taskId: t.id,
      subtaskId: null,
      body: 'first',
      agentId: agent.id,
      agentName: 'alice',
    });
    expect(svc.tasks.get(t.id)!.notes).toBe('second');
    svc.tasks.update(t.id, { notes: 'third' });
    expect(svc.noteVersions.list(t.id).map((v) => [v.body, v.agentName])).toEqual([
      ['second', null],
      ['first', 'alice'],
    ]);
  });

  it('first write to null/blank notes creates no version', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: '   ' });
    svc.tasks.update(t.id, { notes: 'real text' });
    expect(svc.noteVersions.list(t.id)).toEqual([]);
  });

  it('add_note entries never create versions and leave the notes text unchanged', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.tasks.update(t.id, { notes: 'scratch' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'one' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'sub', subtaskId: t.subtasks[0]!.id }, { agentId: agent.id });
    expect(countVersions()).toBe(0);
    expect(svc.tasks.get(t.id)!.notes).toBe('scratch');
    expect(svc.tasks.get(t.id)!.noteEntriesTotal).toBe(2);
  });

  it('clearing notes with null stores the old text', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: 'keep me' });
    svc.tasks.update(t.id, { notes: null });
    expect(svc.tasks.get(t.id)!.notes).toBeNull();
    expect(svc.noteVersions.list(t.id).map((v) => v.body)).toEqual(['keep me']);
  });

  it('unchanged notes value is a no-op (no version, no activity)', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.tasks.update(t.id, { notes: 'same' });
    svc.subtasks.update(t.subtasks[0]!.id, { notes: 'same' });
    const before = svc.tasks.get(t.id)!.activity.length;
    events.length = 0;
    svc.tasks.update(t.id, { notes: 'same' });
    svc.subtasks.update(t.subtasks[0]!.id, { notes: 'same' });
    expect(countVersions()).toBe(0);
    expect(svc.tasks.get(t.id)!.activity.length).toBe(before);
    expect(events).toEqual([]);
  });

  it('subtask replace is scoped to the subtask; task list excludes subtask rows', () => {
    const { project, agent } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b'] });
    const [a, b] = t.subtasks;
    svc.subtasks.update(a!.id, { notes: 'a1' });
    svc.subtasks.update(a!.id, { notes: 'a2' }, { agentId: agent.id });
    svc.subtasks.update(b!.id, { notes: 'b1' });
    svc.subtasks.update(b!.id, { notes: null });
    expect(svc.noteVersions.list(t.id, a!.id)).toEqual([
      expect.objectContaining({ taskId: t.id, subtaskId: a!.id, body: 'a1', agentName: 'alice' }),
    ]);
    expect(svc.noteVersions.list(t.id, b!.id).map((v) => v.body)).toEqual(['b1']);
    expect(svc.noteVersions.list(t.id)).toEqual([]);
  });

  it('list throws NotFoundError for unknown task and for subtask of another task', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    const other = svc.tasks.create({ projectId: project.id, title: 'O', subtasks: ['x'] });
    expect(() => svc.noteVersions.list('nope')).toThrow(NotFoundError);
    expect(() => svc.noteVersions.list(t.id, other.subtasks[0]!.id)).toThrow(/Subtask not found/);
    expect(() => svc.noteVersions.list(t.id, 'nope')).toThrow(NotFoundError);
  });

  it('retention keeps newest NOTE_VERSIONS_PER_TARGET', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.subtasks.update(t.subtasks[0]!.id, { notes: 'sub' });
    svc.subtasks.update(t.subtasks[0]!.id, { notes: 'sub2' });
    const writes = NOTE_VERSIONS_PER_TARGET + 5;
    for (let i = 0; i <= writes; i++) svc.tasks.update(t.id, { notes: `v${i}` });
    const versions = svc.noteVersions.list(t.id);
    expect(versions).toHaveLength(NOTE_VERSIONS_PER_TARGET);
    expect(versions[0]!.body).toBe(`v${writes - 1}`);
    expect(versions.at(-1)!.body).toBe(`v${writes - NOTE_VERSIONS_PER_TARGET}`);
    expect(svc.noteVersions.list(t.id, t.subtasks[0]!.id)).toHaveLength(1);
    expect(countVersions()).toBe(NOTE_VERSIONS_PER_TARGET + 1);
  });

  it('task delete, subtask delete and sync prune keep the rows; purge cascade-deletes them', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a', 'b', 'c'] });
    const [a, b, c] = t.subtasks;
    for (const s of [a!, b!, c!]) {
      svc.subtasks.update(s.id, { notes: '1' });
      svc.subtasks.update(s.id, { notes: '2' });
    }
    svc.tasks.update(t.id, { notes: '1' });
    svc.tasks.update(t.id, { notes: '2' });
    expect(countVersions()).toBe(4);
    svc.subtasks.delete(a!.id);
    expect(countVersions()).toBe(4);
    svc.subtasks.sync(t.id, { items: [{ title: 'b', status: 'todo' }], prune: true });
    expect(svc.noteVersions.list(t.id, b!.id)).toHaveLength(1);
    expect(countVersions()).toBe(4);
    svc.trash.purge();
    expect(countVersions()).toBe(2);
    svc.tasks.delete(t.id);
    expect(countVersions()).toBe(2);
    svc.trash.purge();
    expect(countVersions()).toBe(0);
  });

  it('failing update rolls back the snapshot', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['a'] });
    svc.tasks.update(t.id, { notes: 'old' });
    svc.subtasks.update(t.subtasks[0]!.id, { notes: 'old' });
    const spy = vi.spyOn(svc.activity, 'record').mockImplementation(() => {
      throw new Error('boom');
    });
    expect(() => svc.tasks.update(t.id, { notes: 'new' })).toThrow('boom');
    expect(() => svc.subtasks.update(t.subtasks[0]!.id, { notes: 'new' })).toThrow('boom');
    spy.mockRestore();
    expect(countVersions()).toBe(0);
    expect(svc.tasks.get(t.id)!.notes).toBe('old');
    expect(svc.tasks.get(t.id)!.subtasks[0]!.notes).toBe('old');
  });

  it('restore via update snapshots the current text (reversible)', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: 'original' });
    svc.tasks.update(t.id, { notes: 'summary' });
    const [old] = svc.noteVersions.list(t.id);
    svc.tasks.update(t.id, { notes: old!.body });
    expect(svc.tasks.get(t.id)!.notes).toBe('original');
    expect(svc.noteVersions.list(t.id).map((v) => v.body)).toEqual(['summary', 'original']);
  });

  it('task.updated activity never carries notes text (replaced notes are referenced by their version)', () => {
    const { project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: 'secret' });
    svc.tasks.update(t.id, { notes: 'next' });
    const updated = svc.tasks.get(t.id)!.activity.filter((a) => a.type === 'task.updated');
    const [version] = svc.noteVersions.list(t.id);
    expect(updated.map((a) => a.payload)).toEqual([
      { changed: ['notes'], notesVersionId: version!.id },
      { changed: ['notes'], before: { notes: null } },
    ]);
    expect(JSON.stringify(updated)).not.toMatch(/secret|next/);
  });
});

describe('tasks.listOpenRefs', () => {
  it('returns only open tasks with project names, newest first; no activity, events or agent touch', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { agent, project } = register();
    const other = svc.projects.create({ name: 'other' });
    const a = svc.tasks.create({ projectId: project.id, title: 'a' });
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'));
    const b = svc.tasks.create({ projectId: other.id, title: 'b', status: 'blocked' });
    vi.setSystemTime(new Date('2026-01-01T00:02:00Z'));
    svc.tasks.create({ projectId: project.id, title: 'done', status: 'done' });
    vi.setSystemTime(new Date('2026-01-01T00:03:00Z'));
    const c = svc.tasks.create({ projectId: project.id, title: 'c', status: 'in_progress' });
    vi.setSystemTime(new Date('2026-01-01T00:04:00Z'));
    svc.tasks.update(a.id, { title: 'a2' });

    const seen = svc.agents.get(agent.id)?.lastSeenAt;
    const activityCount = svc.activity.listForProject(project.id, 100).length;
    events.length = 0;
    vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
    expect(svc.tasks.listOpenRefs(100)).toEqual([
      { id: a.id, title: 'a2', status: 'todo', projectId: project.id, projectName: 'demo' },
      { id: c.id, title: 'c', status: 'in_progress', projectId: project.id, projectName: 'demo' },
      { id: b.id, title: 'b', status: 'blocked', projectId: other.id, projectName: 'other' },
    ]);
    expect(events).toEqual([]);
    expect(svc.activity.listForProject(project.id, 100)).toHaveLength(activityCount);
    expect(svc.agents.get(agent.id)?.lastSeenAt).toBe(seen);
  });

  it('respects the limit', () => {
    const { project } = register();
    for (let i = 0; i < 5; i++) svc.tasks.create({ projectId: project.id, title: `t${i}` });
    expect(svc.tasks.listOpenRefs(3)).toHaveLength(3);
    expect(svc.tasks.listOpenRefs(0)).toEqual([]);
  });
});

describe('soft delete', () => {
  const setup = () => {
    const { agent, project } = register();
    const t = svc.tasks.create({ projectId: project.id, title: 'Doomed', subtasks: ['a', 'b'], agentId: agent.id });
    const other = svc.tasks.create({ projectId: project.id, title: 'Other', subtasks: ['x'] });
    events.length = 0;
    return { agent, project, t, other, actor: { agentId: agent.id } };
  };
  const setDeletedAt = (table: 'tasks' | 'subtasks', id: string, iso: string) =>
    sqlite.prepare(`UPDATE ${table} SET deleted_at = ? WHERE id = ?`).run(iso, id);

  it('tasks.delete sets deletedAt and hides the task from list, get, register openTasks, overview and project counts', () => {
    const { project, t } = setup();
    svc.tasks.delete(t.id);
    expect(svc.tasks.get(t.id)).toBeNull();
    expect(svc.tasks.list(project.id).map((x) => x.title)).toEqual(['Other']);
    expect(svc.tasks.list(project.id, { q: 'Doomed' })).toEqual([]);
    expect(register().claimableTasks.map((x) => x.title)).toEqual(['Other']);
    expect(svc.projects.list().find((p) => p.id === project.id)?.taskCounts.total).toBe(1);
    expect(svc.tasks.listOpenRefs(10).map((x) => x.title)).toEqual(['Other']);
    svc.tasks.update(svc.tasks.list(project.id)[0]!.id, { status: 'in_progress' });
    expect(svc.overview.get().tasks.map((x) => x.title)).toEqual(['Other']);
    expect(svc.tasks.get(t.id, { includeDeleted: true })).toMatchObject({ id: t.id, deletedAt: expect.any(String) });
  });

  it('tasks.delete keeps subtask rows and activity rows pointing at the task', () => {
    const { project, t } = setup();
    svc.tasks.delete(t.id);
    expect(sqlite.prepare('SELECT COUNT(*) FROM subtasks WHERE task_id = ?').pluck().get(t.id)).toBe(2);
    const acts = svc.activity.listForProject(project.id, 50).filter((a) => a.taskId === t.id);
    expect(acts.map((a) => a.type)).toEqual(
      expect.arrayContaining(['task.deleted', 'task.created', 'subtask.created']),
    );
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id, status: 'todo' });
  });

  it('mutations on a deleted task throw NotFoundError with the restore hint', () => {
    const { project, t, actor } = setup();
    svc.tasks.delete(t.id);
    const hint = /Task not found: .* \(deleted; restore_task to undo\)/;
    const sub = t.subtasks[0]!.id;
    expect(() => svc.tasks.update(t.id, { title: 'x' })).toThrow(hint);
    expect(() => svc.tasks.addNote(t.id, { text: 'x' })).toThrow(hint);
    expect(() => svc.tasks.addLinks(t.id, { files: ['a.ts'] })).toThrow(hint);
    expect(() => svc.tasks.claim(t.id, actor.agentId)).toThrow(hint);
    expect(() => svc.tasks.move(t.id, {})).toThrow(hint);
    expect(() => svc.tasks.delete(t.id)).toThrow(hint);
    expect(() => svc.subtasks.add(t.id, { titles: ['c'] })).toThrow(hint);
    expect(() => svc.subtasks.update(sub, { status: 'done' })).toThrow(hint);
    expect(() => svc.subtasks.delete(sub)).toThrow(hint);
    expect(() => svc.subtasks.sync(t.id, { items: [] })).toThrow(hint);
    expect(() => svc.tasks.mustGet(t.id)).toThrow(hint);
    expect(() => svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [t.id] })).toThrow(hint);
    expect(() => svc.tasks.mustGet('nope')).toThrow(/^Task not found: nope$/);
  });

  it('tasks.restore brings back the task with its subtasks, records task.restored and emits task.changed', () => {
    const { project, t, agent } = setup();
    svc.tasks.update(t.id, { status: 'in_progress', notes: 'keep me' });
    svc.tasks.delete(t.id);
    events.length = 0;
    const restored = svc.tasks.restore(t.id);
    expect(restored).toMatchObject({
      deletedAt: null,
      status: 'in_progress',
      notes: 'keep me',
      assignedAgentId: agent.id,
    });
    expect(restored.subtasks.map((s) => s.title)).toEqual(['a', 'b']);
    expect(restored.activity[0]).toMatchObject({ type: 'task.restored', payload: { title: 'Doomed' }, agentId: null });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id, status: 'in_progress' });
    expect(svc.tasks.list(project.id).map((x) => x.title)).toEqual(['Doomed', 'Other']);
  });

  it('tasks.restore throws ConflictError for a live task and NotFoundError for an unknown id', () => {
    const { t } = setup();
    expect(() => svc.tasks.restore(t.id)).toThrow(ConflictError);
    expect(() => svc.tasks.restore('nope')).toThrow(NotFoundError);
  });

  it('subtasks.delete soft-deletes: excluded from subtasksOf and subtaskCounts; emits subtask.changed + task.changed', () => {
    const { project, t } = setup();
    const [a] = t.subtasks;
    svc.subtasks.delete(a!.id);
    const d = svc.tasks.get(t.id)!;
    expect(d.subtasks.map((s) => s.title)).toEqual(['b']);
    expect(d.subtaskCounts.total).toBe(1);
    expect(svc.tasks.list(project.id).find((x) => x.id === t.id)?.subtaskCounts.total).toBe(1);
    expect(events).toContainEqual({ type: 'subtask.changed', projectId: project.id, taskId: t.id, subtaskId: a!.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id, status: 'todo' });
    expect(() => svc.subtasks.update(a!.id, { title: 'x' })).toThrow(/Subtask not found: .* \(deleted/);
    expect(() => svc.tasks.addNote(t.id, { text: 'x', subtaskId: a!.id })).toThrow(/Subtask not found/);
  });

  it('subtasks.restore records subtask.restored and does not promote the parent', () => {
    const { project, t } = setup();
    const [a] = t.subtasks;
    svc.subtasks.delete(a!.id);
    events.length = 0;
    const sub = svc.subtasks.restore(a!.id);
    expect(sub).toMatchObject({ id: a!.id, deletedAt: null, position: 1 });
    const d = svc.tasks.get(t.id)!;
    expect(d.status).toBe('todo');
    expect(d.subtasks.map((s) => s.title)).toEqual(['a', 'b']);
    expect(d.activity[0]).toMatchObject({ type: 'subtask.restored', subtaskId: a!.id, payload: { title: 'a' } });
    expect(events).toContainEqual({ type: 'subtask.changed', projectId: project.id, taskId: t.id, subtaskId: a!.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: t.id, status: 'todo' });
  });

  it('subtasks.restore throws ConflictError when the parent is deleted or the subtask is not deleted', () => {
    const { t } = setup();
    const [a, b] = t.subtasks;
    expect(() => svc.subtasks.restore(b!.id)).toThrow('Subtask is not deleted');
    svc.subtasks.delete(a!.id);
    svc.tasks.delete(t.id);
    expect(() => svc.subtasks.restore(a!.id)).toThrow('Parent task is deleted; restore the task first');
    expect(() => svc.subtasks.restore('nope')).toThrow(NotFoundError);
  });

  it('a subtask deleted before its task stays deleted after the task is restored', () => {
    const { project, t } = setup();
    const [a] = t.subtasks;
    svc.subtasks.delete(a!.id);
    svc.tasks.delete(t.id);
    // Hidden with its task: not in the trash's subtask list while the task is deleted.
    expect(svc.tasks.trash(project.id).subtasks).toEqual([]);
    svc.tasks.restore(t.id);
    expect(svc.tasks.get(t.id)!.subtasks.map((s) => s.title)).toEqual(['b']);
    expect(svc.tasks.trash(project.id).subtasks.map((s) => [s.title, s.taskTitle])).toEqual([['a', 'Doomed']]);
    svc.subtasks.restore(a!.id);
    expect(svc.tasks.get(t.id)!.subtasks.map((s) => s.title)).toEqual(['a', 'b']);
  });

  it('sync prune soft-deletes; trashed subtasks are never matched or resurrected', () => {
    const { project, t } = setup();
    svc.subtasks.sync(t.id, { items: [{ title: 'a', status: 'todo' }], prune: true });
    expect(svc.tasks.get(t.id)!.subtasks.map((s) => s.title)).toEqual(['a']);
    expect(svc.tasks.trash(project.id).subtasks.map((s) => s.title)).toEqual(['b']);
    const d = svc.subtasks.sync(t.id, {
      items: [
        { title: 'a', status: 'todo' },
        { title: 'b', status: 'done' },
      ],
    });
    expect(d.subtasks.map((s) => [s.title, s.status, s.position])).toEqual([
      ['a', 'todo', 1],
      ['b', 'done', 3],
    ]);
    expect(svc.tasks.trash(project.id).subtasks).toHaveLength(1);
  });

  it('tasks.list({deleted:true}) and trash() list deleted tasks and deleted subtasks of live tasks, newest first', () => {
    const { project, t, other } = setup();
    const third = svc.tasks.create({ projectId: project.id, title: 'Third', status: 'done' });
    svc.tasks.update(third.id, { archived: true });
    svc.tasks.delete(t.id);
    svc.tasks.delete(third.id);
    svc.subtasks.delete(other.subtasks[0]!.id);
    setDeletedAt('tasks', t.id, '2026-01-01T00:00:00.000Z');
    expect(svc.tasks.list(project.id, { deleted: true }).map((x) => x.title)).toEqual(['Third', 'Doomed']);
    expect(svc.tasks.list(project.id, { deleted: true, status: ['done'] }).map((x) => x.title)).toEqual(['Third']);
    const trash = svc.tasks.trash(project.id);
    expect(trash.tasks.map((x) => [x.title, x.subtaskCounts.total])).toEqual([
      ['Third', 0],
      ['Doomed', 2],
    ]);
    expect(trash.subtasks).toEqual([
      expect.objectContaining({ title: 'x', taskTitle: 'Other', deletedAt: expect.any(String) }),
    ]);
    expect(() => svc.tasks.trash('nope')).toThrow(NotFoundError);
  });

  it('archiveDone skips deleted tasks; deleted prerequisites never block claims', () => {
    const { project, t, agent } = setup();
    const done = svc.tasks.create({ projectId: project.id, title: 'Done', status: 'done' });
    svc.tasks.delete(done.id);
    expect(svc.tasks.archiveDone({ projectId: project.id, olderThanDays: 0 }).archived).toBe(0);
    const c = svc.tasks.create({ projectId: project.id, title: 'C', blockedBy: [t.id] });
    svc.tasks.delete(t.id);
    expect(svc.tasks.claim(c.id, agent.id)).toMatchObject({ status: 'in_progress', blockedBy: [] });
  });

  it('trash.purge removes only soft-deleted rows older than the cutoff, nulls activity ids and records trash.purged per project', () => {
    const { project, t, other } = setup();
    const p2 = svc.projects.create({ name: 'second' });
    const t2 = svc.tasks.create({ projectId: p2.id, title: 'P2 task' });
    const fresh = svc.tasks.create({ projectId: project.id, title: 'Fresh' });
    svc.tasks.delete(t.id);
    svc.tasks.delete(t2.id);
    svc.tasks.delete(fresh.id);
    svc.subtasks.delete(other.subtasks[0]!.id);
    const old = '2026-01-01T00:00:00.000Z';
    setDeletedAt('tasks', t.id, old);
    setDeletedAt('tasks', t2.id, old);
    setDeletedAt('subtasks', other.subtasks[0]!.id, old);
    events.length = 0;

    const nowMs = Date.parse('2026-03-01T00:00:00.000Z');
    const r = svc.trash.purge({ olderThanDays: 30, nowMs });
    expect(r).toEqual({
      dryRun: false,
      projects: [
        { projectId: project.id, projectName: 'demo', tasks: 1, subtasks: 3 },
        { projectId: p2.id, projectName: 'second', tasks: 1, subtasks: 0 },
      ],
    });
    expect(sqlite.prepare('SELECT COUNT(*) FROM tasks WHERE id IN (?, ?)').pluck().get(t.id, t2.id)).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) FROM subtasks WHERE task_id = ?').pluck().get(t.id)).toBe(0);
    expect(svc.tasks.get(fresh.id, { includeDeleted: true })).not.toBeNull();
    expect(sqlite.prepare('SELECT COUNT(*) FROM activity WHERE task_id = ?').pluck().get(t.id)).toBe(0);
    expect(
      sqlite.prepare('SELECT COUNT(*) FROM activity WHERE subtask_id = ?').pluck().get(other.subtasks[0]!.id),
    ).toBe(0);
    const feed = svc.activity.listForProject(project.id, 100);
    expect(feed.filter((a) => a.type === 'task.deleted' && a.taskId === null)).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      type: 'trash.purged',
      taskId: null,
      agentId: null,
      payload: { tasks: 1, subtasks: 3, olderThanDays: 30 },
    });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id });
    expect(svc.tasks.trash(project.id).tasks.map((x) => x.title)).toEqual(['Fresh']);
    expect(() => svc.tasks.restore(t.id)).toThrow(NotFoundError);
  });

  it('trash.purge dryRun reports counts and writes nothing; projectId scopes it', () => {
    const { project, t } = setup();
    const p2 = svc.projects.create({ name: 'second' });
    const t2 = svc.tasks.create({ projectId: p2.id, title: 'P2 task' });
    svc.tasks.delete(t.id);
    svc.tasks.delete(t2.id);
    const before = sqlite.prepare('SELECT COUNT(*) FROM activity').pluck().get();
    const dry = svc.trash.purge({ dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.projects.map((p) => [p.projectName, p.tasks, p.subtasks])).toEqual([
      ['demo', 1, 2],
      ['second', 1, 0],
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) FROM activity').pluck().get()).toBe(before);
    expect(svc.tasks.trash(project.id).tasks).toHaveLength(1);
    const scoped = svc.trash.purge({ projectId: p2.id });
    expect(scoped.projects.map((p) => p.projectName)).toEqual(['second']);
    expect(svc.tasks.trash(project.id).tasks).toHaveLength(1);
    expect(svc.tasks.trash(p2.id).tasks).toHaveLength(0);
    expect(svc.trash.purge({ olderThanDays: 1 }).projects).toEqual([]);
    expect(() => svc.trash.purge({ projectId: 'nope' })).toThrow(NotFoundError);
  });

  it('metrics: a restored task counts again; changelog hides trashed tasks', () => {
    const { project, t } = setup();
    svc.tasks.update(t.id, { status: 'done' });
    svc.tasks.delete(t.id);
    expect(svc.changelog.build(project.id).entries).toEqual([]);
    const now = Date.now() + 1000;
    const window = { from: new Date(now - 60_000).toISOString(), to: new Date(now + 60_000).toISOString() };
    expect(svc.metrics.forProject(project.id, window, now).tasks.find((x) => x.id === t.id)?.deleted).toBe(true);
    svc.tasks.restore(t.id);
    expect(svc.changelog.build(project.id).entries.map((e) => e.taskId)).toEqual([t.id]);
    expect(svc.metrics.forProject(project.id, window, now + 1000).tasks.find((x) => x.id === t.id)?.deleted).toBe(
      false,
    );
  });
});

describe('priority and WIP', () => {
  const pageQuery = (q: Record<string, unknown>) => TaskPageQuerySchema.parse(q);

  it('create defaults to p2, takes p0; update records task.updated {changed: [priority]}; equal value is a no-op', () => {
    const p = svc.projects.create({ name: 'demo' });
    const a = svc.tasks.create({ projectId: p.id, title: 'A' });
    const b = svc.tasks.create({ projectId: p.id, title: 'B', priority: 'p0' });
    expect([a.priority, b.priority]).toEqual(['p2', 'p0']);
    const created = (id: string) => svc.activity.listForTask(id).find((x) => x.type === 'task.created')!.payload;
    expect(created(b.id)).toMatchObject({ priority: 'p0' });

    expect(svc.tasks.update(a.id, { priority: 'p1' }).priority).toBe('p1');
    const updates = () => svc.activity.listForTask(a.id).filter((x) => x.type === 'task.updated');
    expect(updates().map((x) => x.payload)).toEqual([{ changed: ['priority'], before: { priority: 'p2' } }]);
    svc.tasks.update(a.id, { priority: 'p1' });
    expect(updates()).toHaveLength(1);
    expect(svc.tasks.list(p.id).find((t) => t.id === a.id)?.priority).toBe('p1');
  });

  it('list filter priority combines with status and milestone', () => {
    const p = svc.projects.create({ name: 'demo' });
    const m = svc.milestones.create(p.id, { name: 'v1' });
    svc.tasks.create({ projectId: p.id, title: 'A', priority: 'p0' });
    svc.tasks.create({ projectId: p.id, title: 'B', priority: 'p0', status: 'done', milestoneId: m.id });
    svc.tasks.create({ projectId: p.id, title: 'C', priority: 'p1', milestoneId: m.id });
    svc.tasks.create({ projectId: p.id, title: 'D' });
    const titles = (filter: Parameters<Services['tasks']['list']>[1]) =>
      svc.tasks.list(p.id, filter).map((t) => t.title);
    expect(titles({ priority: ['p0'] })).toEqual(['A', 'B']);
    expect(titles({ priority: ['p0', 'p1'] })).toEqual(['A', 'B', 'C']);
    expect(titles({ priority: ['p0'], status: ['todo'] })).toEqual(['A']);
    expect(titles({ priority: ['p0', 'p1'], milestone: m.id })).toEqual(['B', 'C']);
    expect(titles({ priority: ['p3'] })).toEqual([]);
  });

  it('page(sort: priority) orders by priority, then board order, with a continuous priority cursor', () => {
    const p = svc.projects.create({ name: 'demo' });
    const spec = [
      ['a', 'p2'],
      ['b', 'p0'],
      ['c', 'p3'],
      ['d', 'p0'],
      ['e', 'p1'],
      ['f', 'p2'],
    ] as const;
    for (const [title, priority] of spec) svc.tasks.create({ projectId: p.id, title, priority });

    const all: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = svc.tasks.page(p.id, pageQuery({ sort: 'priority', limit: 2, ...(cursor ? { cursor } : {}) }));
      expect(page.total).toBe(6);
      all.push(...page.items.map((t) => t.title));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(all).toEqual(['b', 'd', 'e', 'a', 'f', 'c']);

    // Default sort is board order; a cursor of one sort is rejected by the other.
    const board = svc.tasks.page(p.id, pageQuery({ limit: 2 }));
    expect(board.items.map((t) => t.title)).toEqual(['a', 'b']);
    const prio = svc.tasks.page(p.id, pageQuery({ sort: 'priority', limit: 2 }));
    expect(() => svc.tasks.page(p.id, pageQuery({ limit: 2, cursor: prio.nextCursor }))).toThrow(InvalidInputError);
    expect(() => svc.tasks.page(p.id, pageQuery({ sort: 'priority', limit: 2, cursor: board.nextCursor }))).toThrow(
      InvalidInputError,
    );
    // Filters still apply with the priority sort.
    const filtered = svc.tasks.page(p.id, pageQuery({ sort: 'priority', priority: 'p2,p3' }));
    expect(filtered.items.map((t) => t.title)).toEqual(['a', 'f', 'c']);
  });

  it('register lists claimable tasks: own first, then p0..p3, then position', () => {
    const { agent, project } = register('alice');
    const p = project.id;
    svc.tasks.create({ projectId: p, title: 'low', priority: 'p3' });
    svc.tasks.create({ projectId: p, title: 'normal' });
    svc.tasks.create({ projectId: p, title: 'urgent', priority: 'p0' });
    svc.tasks.create({ projectId: p, title: 'own-normal', agentId: agent.id });
    svc.tasks.create({ projectId: p, title: 'urgent-2', priority: 'p0' });
    svc.tasks.create({ projectId: p, title: 'own-high', agentId: agent.id, priority: 'p1' });
    const r = register('alice');
    expect(r.claimableTasks.map((t) => t.title)).toEqual([
      'own-high',
      'own-normal',
      'urgent',
      'urgent-2',
      'normal',
      'low',
    ]);
  });

  it('wipWarning: off at limit 0, quiet at count == limit, text above it; archived / deleted / other agents never count', () => {
    const { agent, project } = register('alice');
    const bob = register('bob').agent;
    const p = project.id;
    const long = 'Long title '.repeat(10).trim();
    const t1 = svc.tasks.create({ projectId: p, title: 'One' });
    const t2 = svc.tasks.create({ projectId: p, title: long });
    const t3 = svc.tasks.create({ projectId: p, title: 'Three' });
    svc.tasks.claim(t1.id, agent.id);
    svc.tasks.claim(t2.id, agent.id);
    svc.tasks.create({ projectId: p, title: 'Bob', agentId: bob.id, status: 'in_progress' });
    expect(svc.tasks.wipWarning(agent.id)).toBeUndefined(); // limit 0 = off

    svc.projects.update(p, { wipLimit: 2 });
    expect(svc.tasks.wipWarning(agent.id)).toBeUndefined(); // 2 == limit: not exceeded
    svc.tasks.claim(t3.id, agent.id);
    const activityCount = svc.activity.listForProject(p, 100).length;
    expect(svc.tasks.wipWarning(agent.id)).toBe(
      `WIP limit exceeded: you now have 3 tasks in progress (limit 2): #${t1.id} 'One', #${t2.id} '${long.slice(0, 59)}…', ` +
        `#${t3.id} 'Three'. Finish or release_task one before taking more.`,
    );
    expect(svc.activity.listForProject(p, 100)).toHaveLength(activityCount); // read-only
    expect(svc.tasks.wipWarning(bob.id)).toBeUndefined();

    // archived (done) and deleted tasks never count
    svc.tasks.update(t3.id, { status: 'done' });
    svc.tasks.update(t3.id, { archived: true });
    expect(svc.tasks.wipWarning(agent.id)).toBeUndefined();
    const t4 = svc.tasks.create({ projectId: p, title: 'Four', agentId: agent.id, status: 'in_progress' });
    expect(svc.tasks.wipWarning(agent.id)).toMatch(/you now have 3 tasks/);
    svc.tasks.delete(t4.id);
    expect(svc.tasks.wipWarning(agent.id)).toBeUndefined();
  });

  it('wipWarning lists at most 5 tasks, then an ellipsis', () => {
    const { agent, project } = register('alice');
    svc.projects.update(project.id, { wipLimit: 1 });
    for (let i = 1; i <= 7; i++) {
      svc.tasks.create({ projectId: project.id, title: `T${i}`, agentId: agent.id, status: 'in_progress' });
    }
    const warning = svc.tasks.wipWarning(agent.id)!;
    expect(warning).toMatch(/^WIP limit exceeded: you now have 7 tasks in progress \(limit 1\): /);
    expect(warning.match(/#[\w-]+ 'T\d'/g)).toHaveLength(5);
    expect(warning).toContain("'T5', …. Finish or release_task one before taking more.");
  });

  it('review gate: in_review tasks are not WIP, not claimable, and keep their priority in the priority sort / filter', () => {
    const { agent, project } = register('alice');
    const p = project.id;
    svc.projects.update(p, { reviewRequired: true, wipLimit: 1 });
    const done1 = svc.tasks.create({
      projectId: p,
      title: 'review-low',
      priority: 'p3',
      agentId: agent.id,
      status: 'in_progress',
    });
    const done2 = svc.tasks.create({
      projectId: p,
      title: 'review-urgent',
      priority: 'p0',
      agentId: agent.id,
      status: 'in_progress',
    });
    svc.tasks.update(done1.id, { status: 'in_review' });
    svc.tasks.update(done2.id, { status: 'in_review' });
    svc.tasks.create({ projectId: p, title: 'todo-high', priority: 'p1' });
    const working = svc.tasks.create({ projectId: p, title: 'working', agentId: agent.id, status: 'in_progress' });
    // One in_progress task at limit 1: tasks waiting for the human's review are finished work, not WIP.
    expect(svc.tasks.wipWarning(agent.id)).toBeUndefined();
    expect(register('alice').claimableTasks.map((t) => t.title)).toEqual(['working', 'todo-high']);

    const inReview = svc.tasks.page(p, pageQuery({ sort: 'priority', status: 'in_review' }));
    expect(inReview.items.map((t) => [t.title, t.priority])).toEqual([
      ['review-urgent', 'p0'],
      ['review-low', 'p3'],
    ]);
    expect(svc.tasks.list(p, { priority: ['p0'], status: ['in_review'] }).map((t) => t.title)).toEqual([
      'review-urgent',
    ]);
    // Sent back: in_progress again, so it counts toward the WIP limit.
    svc.tasks.returnFromReview(done2.id, { comment: 'Needs a test' });
    expect(svc.tasks.wipWarning(agent.id)).toMatch(/you now have 2 tasks in progress \(limit 1\)/);
    expect(svc.tasks.mustGet(working.id).status).toBe('in_progress');
  });

  it('project wipLimit: update records project.updated {changed: [wipLimit]}; equal value is a no-op', () => {
    const p = svc.projects.create({ name: 'demo' });
    expect(p.wipLimit).toBe(0);
    expect(svc.projects.update(p.id, { wipLimit: 3 }).wipLimit).toBe(3);
    svc.projects.update(p.id, { wipLimit: 3 });
    const updates = svc.activity.listForProject(p.id, 10).filter((a) => a.type === 'project.updated');
    expect(updates.map((a) => a.payload)).toEqual([{ changed: ['wipLimit'] }]);
  });
});

describe('task.changed carries status / from (CONTRACT "Events")', () => {
  it('a status change sends the new status and the old one; other changes send the status only', () => {
    const p = svc.projects.create({ name: 'demo' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T' });
    events.length = 0;
    svc.tasks.update(t.id, { status: 'blocked' });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: p.id, taskId: t.id, status: 'blocked', from: 'todo' },
    ]);
    events.length = 0;
    svc.tasks.update(t.id, { title: 'Renamed' });
    expect(events.filter((e) => e.type === 'task.changed')).toEqual([
      { type: 'task.changed', projectId: p.id, taskId: t.id, status: 'blocked' },
    ]);
  });

  it('a move to another column sends both statuses; the parent gets its own status', () => {
    const p = svc.projects.create({ name: 'demo' });
    const parent = svc.tasks.create({ projectId: p.id, title: 'Epic', status: 'in_progress' });
    const t = svc.tasks.create({ projectId: p.id, title: 'T', parentId: parent.id });
    events.length = 0;
    svc.tasks.move(t.id, { status: 'done', beforeId: null });
    const changed = events.filter((e) => e.type === 'task.changed');
    expect(changed).toContainEqual({
      type: 'task.changed',
      projectId: p.id,
      taskId: t.id,
      status: 'done',
      from: 'todo',
    });
    expect(changed).toContainEqual({ type: 'task.changed', projectId: p.id, taskId: parent.id, status: 'in_progress' });
  });
});
