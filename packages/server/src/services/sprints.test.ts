import {
  CompleteSprintInput,
  CreateSprintInput,
  MAX_SPRINTS_PER_PROJECT,
  type ServerEvent,
  SetSprintInput,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { addDays, daysLeftUtc } from './sprints.js';

const TODAY = '2026-10-13';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus, { sprints: { clock: () => new Date(`${TODAY}T15:30:00.000Z`) } });
});

afterEach(() => sqlite.close());

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  events.length = 0;
  return { agent, project, actor: { agentId: agent.id } };
};

/** `sprint.*` activity of the project, oldest first. */
const sprintActivity = (projectId: string) =>
  svc.activity
    .listForProject(projectId, 200)
    .filter((a) => a.type.startsWith('sprint.'))
    .reverse()
    .map((a) => [a.type, a.payload] as const);

const sprintUpdates = (taskId: string) =>
  svc.tasks
    .mustGet(taskId)
    .activity.filter(
      (a) => a.type === 'task.updated' && (a.payload as { changed?: string[] }).changed?.includes('sprintId'),
    )
    .map((a) => (a.payload as { sprintId: unknown }).sprintId);

const setCompletedAt = (id: string, at: string) =>
  sqlite.prepare('UPDATE sprints SET completed_at = ? WHERE id = ?').run(at, id);

describe('sprints service: create', () => {
  it('defaults: today (UTC), then the day after the latest non-completed sprint; 14 days long', () => {
    const { project, actor } = setup();
    const s1 = svc.sprints.create(project.id, { name: 'Sprint 1' }, actor);
    expect(s1).toMatchObject({
      name: 'Sprint 1',
      goal: null,
      startDate: TODAY,
      endDate: '2026-10-26',
      state: 'planned',
      startedAt: null,
      completedAt: null,
    });
    expect(s1).not.toHaveProperty('completedStats');
    const s2 = svc.sprints.create(project.id, { name: 'Sprint 2', goal: 'Ship it' });
    expect([s2.startDate, s2.endDate, s2.goal]).toEqual(['2026-10-27', '2026-11-09', 'Ship it']);
    // A start date alone gets the default length.
    expect(svc.sprints.create(project.id, { name: 'Later', startDate: '2027-01-01' }).endDate).toBe('2027-01-14');
    expect(
      svc.sprints.create(project.id, { name: 'Short', startDate: '2027-03-01', endDate: '2027-03-01' }).endDate,
    ).toBe('2027-03-01');
    expect(sprintActivity(project.id)[0]).toEqual([
      'sprint.created',
      { name: 'Sprint 1', startDate: TODAY, endDate: '2026-10-26' },
    ]);
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
  });

  it('a completed sprint or one that ended in the past does not push the default start beyond today', () => {
    const { project } = setup();
    svc.sprints.create(project.id, { name: 'Old', startDate: '2026-01-01', endDate: '2026-01-14' });
    expect(svc.sprints.create(project.id, { name: 'Now' }).startDate).toBe(TODAY);
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    const done = svc.sprints.create(other.id, { name: 'Done', startDate: '2026-12-01', endDate: '2026-12-31' });
    svc.sprints.start(done.id);
    svc.sprints.complete(done.id, { openTasks: 'backlog' });
    expect(svc.sprints.create(other.id, { name: 'Next' }).startDate).toBe(TODAY);
  });

  it('rejects a taken name (case-insensitive), reserved names, end before start, the cap and an unknown project', () => {
    const { project } = setup();
    svc.sprints.create(project.id, { name: 'Alpha' });
    expect(() => svc.sprints.create(project.id, { name: 'ALPHA' })).toThrow(
      new ConflictError('Sprint name already exists: ALPHA'),
    );
    for (const name of ['none', 'Active', 'BACKLOG']) {
      expect(CreateSprintInput.safeParse({ name }).success).toBe(false);
      expect(() => svc.sprints.create(project.id, { name })).toThrow(InvalidInputError);
    }
    expect(CreateSprintInput.safeParse({ name: 'x', startDate: '2026-10-10', endDate: '2026-10-09' }).success).toBe(
      false,
    );
    expect(() => svc.sprints.create(project.id, { name: 'Past', endDate: '2026-10-01' })).toThrow(
      new InvalidInputError('endDate must not be before startDate'),
    );
    expect(() => svc.sprints.create('nope', { name: 'X' })).toThrow(NotFoundError);
    const insert = sqlite.prepare(
      "INSERT INTO sprints (id, project_id, name, start_date, end_date, state, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-02', 'completed', 'x', 'x')",
    );
    for (let i = 1; i < MAX_SPRINTS_PER_PROJECT; i++) insert.run(`cap-${i}`, project.id, `Cap ${i}`);
    expect(() => svc.sprints.create(project.id, { name: 'One more' })).toThrow(
      new ConflictError(`Too many sprints in the project (max ${MAX_SPRINTS_PER_PROJECT})`),
    );
    expect(sprintActivity(project.id)).toHaveLength(1);
  });
});

describe('sprints service: lookups', () => {
  it('get / getByName (case-insensitive) / mustGetByName lists the names / active', () => {
    const { project } = setup();
    const a = svc.sprints.create(project.id, { name: 'Alpha' });
    svc.sprints.create(project.id, { name: 'Beta' });
    expect(svc.sprints.get(a.id)?.name).toBe('Alpha');
    expect(svc.sprints.get('nope')).toBeNull();
    expect(() => svc.sprints.mustGet('nope')).toThrow(NotFoundError);
    expect(svc.sprints.getByName(project.id, ' alpha ')?.id).toBe(a.id);
    expect(() => svc.sprints.mustGetByName(project.id, 'gamma')).toThrow(
      'Sprint not found: gamma (available: Alpha, Beta)',
    );
    const empty = svc.agents.register({ name: 'bob', project: 'empty' }).project;
    expect(() => svc.sprints.mustGetByName(empty.id, 'x')).toThrow('Sprint not found: x (none defined)');
    expect(svc.sprints.active(project.id)).toBeNull();
    svc.sprints.start(a.id);
    expect(svc.sprints.active(project.id)?.id).toBe(a.id);
  });
});

describe('sprints service: update', () => {
  it('capacityHours: set on create, updated, null clears it, listed; invalid values are rejected', () => {
    const { project } = setup();
    const a = svc.sprints.create(project.id, { name: 'Cap', capacityHours: 40.5 });
    expect(a.capacityHours).toBe(40.5);
    expect(svc.sprints.create(project.id, { name: 'NoCap' }).capacityHours).toBeNull();
    expect(svc.sprints.update(a.id, { capacityHours: 60 }).capacityHours).toBe(60);
    expect(svc.sprints.list(project.id).find((x) => x.id === a.id)?.capacityHours).toBe(60);
    expect(svc.sprints.update(a.id, { capacityHours: null }).capacityHours).toBeNull();
    expect(CreateSprintInput.safeParse({ name: 'X', capacityHours: 0 }).success).toBe(false);
    expect(CreateSprintInput.safeParse({ name: 'X', capacityHours: 10001 }).success).toBe(false);
  });

  it('diffs the fields, a no-op writes nothing, goal null clears it, rename conflicts and bad dates are rejected', () => {
    const { project, actor } = setup();
    const a = svc.sprints.create(project.id, { name: 'Alpha', goal: 'g' });
    svc.sprints.create(project.id, { name: 'Beta' });
    events.length = 0;
    const before = sprintActivity(project.id).length;
    expect(svc.sprints.update(a.id, { name: 'Alpha', goal: 'g', startDate: a.startDate })).toEqual(a);
    expect(sprintActivity(project.id)).toHaveLength(before);
    expect(events).toEqual([]);
    const up = svc.sprints.update(a.id, { name: 'Alpha 2', goal: null, endDate: '2026-10-20' }, actor);
    expect([up.name, up.goal, up.endDate]).toEqual(['Alpha 2', null, '2026-10-20']);
    expect(sprintActivity(project.id).at(-1)).toEqual([
      'sprint.updated',
      { name: 'Alpha 2', changed: ['name', 'goal', 'endDate'] },
    ]);
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
    expect(() => svc.sprints.update(a.id, { name: 'beta' })).toThrow(
      new ConflictError('Sprint name already exists: beta'),
    );
    expect(() => svc.sprints.update(a.id, { name: 'none' })).toThrow(InvalidInputError);
    expect(() => svc.sprints.update(a.id, { startDate: '2026-10-21' })).toThrow(
      new InvalidInputError('endDate must not be before startDate'),
    );
    // The active sprint can still be edited.
    svc.sprints.start(a.id);
    expect(svc.sprints.update(a.id, { endDate: '2026-10-27' }).endDate).toBe('2026-10-27');
    expect(() => svc.sprints.update('nope', { goal: 'x' })).toThrow(NotFoundError);
  });
});

describe('sprints service: start', () => {
  it('planned -> active; one active sprint per project (also enforced by the DB); other transitions are rejected', () => {
    const { project, actor } = setup();
    const a = svc.sprints.create(project.id, { name: 'Alpha' });
    const b = svc.sprints.create(project.id, { name: 'Beta' });
    events.length = 0;
    const started = svc.sprints.start(a.id, actor);
    expect(started.state).toBe('active');
    expect(started.startedAt).not.toBeNull();
    expect(sprintActivity(project.id).at(-1)).toEqual([
      'sprint.started',
      { name: 'Alpha', sprintId: a.id, startDate: a.startDate, endDate: a.endDate },
    ]);
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
    expect(() => svc.sprints.start(b.id)).toThrow(new ConflictError('Sprint Alpha is already active'));
    expect(() => svc.sprints.start(a.id)).toThrow(new ConflictError('Sprint Alpha is already active'));
    expect(() => sqlite.prepare("UPDATE sprints SET state = 'active' WHERE id = ?").run(b.id)).toThrow(/UNIQUE/);
    // Another project has its own active sprint.
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    expect(svc.sprints.start(svc.sprints.create(other.id, { name: 'Alpha' }).id).state).toBe('active');
    svc.sprints.complete(a.id, { openTasks: 'backlog' });
    expect(() => svc.sprints.start(a.id)).toThrow(new ConflictError('Sprint Alpha is completed (read-only)'));
    expect(svc.sprints.start(b.id).state).toBe('active');
    expect(() => svc.sprints.start('nope')).toThrow(NotFoundError);
  });
});

describe('sprints service: stats and list', () => {
  it('counts live tasks (archived included, deleted excluded) and sums S/M/L/XL + numeric estimates', () => {
    const { project } = setup();
    const s = svc.sprints.create(project.id, { name: 'Alpha' });
    const make = (title: string, extra: Record<string, unknown> = {}) =>
      svc.tasks.create({ projectId: project.id, title, sprintId: s.id, ...extra });
    make('s', { estimate: 'S', status: 'done' }); // 30
    make('m', { estimate: 'M' }); // 120
    make('l', { estimate: 'L', status: 'done' }); // 480
    make('xl', { estimate: 'XL' }); // 1440
    make('n', { estimate: 45 }); // 45
    make('u'); // unestimated
    const archived = make('archived', { estimate: 'S', status: 'done' });
    sqlite.prepare("UPDATE tasks SET archived_at = '2026-10-13T00:00:00.000Z' WHERE id = ?").run(archived.id);
    svc.tasks.delete(make('deleted', { estimate: 'XL', status: 'done' }).id);
    svc.tasks.create({ projectId: project.id, title: 'backlog', estimate: 'XL' });
    expect(svc.sprints.list(project.id)[0]!.stats).toEqual({
      total: 7,
      done: 3,
      open: 4,
      estimatedMinutes: 30 + 120 + 480 + 1440 + 45 + 30,
      doneMinutes: 30 + 480 + 30,
      unestimated: 1,
    });
    expect(svc.sprints.mustGetWithStats(s.id).stats.total).toBe(7);
  });

  it('lists active first, then planned by start date, then completed newest first; 404 for an unknown project', () => {
    const { project } = setup();
    const late = svc.sprints.create(project.id, { name: 'Late', startDate: '2027-02-01' });
    const early = svc.sprints.create(project.id, { name: 'Early', startDate: '2027-01-01' });
    const c1 = svc.sprints.create(project.id, { name: 'C1' });
    const c2 = svc.sprints.create(project.id, { name: 'C2' });
    const act = svc.sprints.create(project.id, { name: 'Now' });
    for (const c of [c1, c2]) {
      svc.sprints.start(c.id);
      svc.sprints.complete(c.id, { openTasks: 'backlog' });
    }
    setCompletedAt(c1.id, '2026-10-01T00:00:00.000Z');
    setCompletedAt(c2.id, '2026-10-05T00:00:00.000Z');
    svc.sprints.start(act.id);
    expect(svc.sprints.list(project.id).map((s) => s.name)).toEqual(['Now', 'Early', 'Late', 'C2', 'C1']);
    expect(late.state).toBe('planned');
    expect(early.state).toBe('planned');
    expect(() => svc.sprints.list('nope')).toThrow(NotFoundError);
  });
});

describe('sprints service: complete', () => {
  const plan = () => {
    const ctx = setup();
    const { project } = ctx;
    const s = svc.sprints.create(project.id, { name: 'Alpha' });
    const next = svc.sprints.create(project.id, { name: 'Beta' });
    const t = (title: string, extra: Record<string, unknown> = {}) =>
      svc.tasks.create({ projectId: project.id, title, sprintId: s.id, ...extra });
    const done = t('done', { status: 'done', estimate: 'M' });
    const open1 = t('open 1', { estimate: 'S' });
    const open2 = t('open 2', { status: 'in_progress' });
    svc.sprints.start(s.id);
    events.length = 0;
    return { ...ctx, s, next, done, open1, open2 };
  };

  it('backlog: freezes the stats before the carry-over, moves the open tasks to the backlog (task.updated each)', () => {
    const { project, actor, s, done, open1, open2 } = plan();
    const res = svc.sprints.complete(s.id, { openTasks: 'backlog' }, actor);
    const snapshot = {
      total: 3,
      done: 1,
      open: 2,
      estimatedMinutes: 150,
      doneMinutes: 120,
      unestimated: 1,
      carriedOver: 2,
      openTasks: 'backlog',
      toSprintId: null,
    };
    expect(res.moved.sort()).toEqual([open1.id, open2.id].sort());
    expect(res.sprint).toMatchObject({ state: 'completed', completedStats: snapshot });
    expect(res.sprint.completedAt).not.toBeNull();
    // `stats` of a completed sprint = the snapshot (without the carry-over fields).
    expect(res.sprint.stats).toEqual({
      total: 3,
      done: 1,
      open: 2,
      estimatedMinutes: 150,
      doneMinutes: 120,
      unestimated: 1,
    });
    expect(svc.tasks.mustGet(open1.id).sprintId).toBeNull();
    expect(svc.tasks.mustGet(done.id).sprintId).toBe(s.id);
    expect(sprintUpdates(open1.id)).toEqual([{ from: s.id, to: null }]);
    expect(sprintActivity(project.id).at(-1)).toEqual([
      'sprint.completed',
      { name: 'Alpha', sprintId: s.id, stats: snapshot, moved: 2 },
    ]);
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id });
    expect(svc.sprints.active(project.id)).toBeNull();
  });

  it('keep: open tasks stay in the read-only sprint, may leave it later, and the snapshot stays frozen', () => {
    const { project, s, next, open1 } = plan();
    const res = svc.sprints.complete(s.id, { openTasks: 'keep' });
    expect(res.moved).toEqual([]);
    expect(res.sprint.completedStats).toMatchObject({ carriedOver: 2, openTasks: 'keep', toSprintId: null });
    expect(svc.tasks.mustGet(open1.id).sprintId).toBe(s.id);
    expect(events).not.toContainEqual({ type: 'task.changed', projectId: project.id });
    // Read-only: no edit, no start, no delete, no complete, no task planned into it.
    expect(() => svc.sprints.update(s.id, { goal: 'x' })).toThrow(
      new ConflictError('Sprint Alpha is completed (read-only)'),
    );
    expect(() => svc.sprints.delete(s.id)).toThrow(new ConflictError('Sprint Alpha is completed (read-only)'));
    expect(() => svc.sprints.complete(s.id, { openTasks: 'backlog' })).toThrow(
      new ConflictError('Sprint Alpha is completed (read-only)'),
    );
    expect(() => svc.tasks.create({ projectId: project.id, title: 'x', sprintId: s.id })).toThrow(ConflictError);
    // Moving a kept task out is allowed; the frozen stats do not change.
    svc.tasks.update(open1.id, { sprintId: next.id });
    svc.tasks.update(svc.tasks.list(project.id, { sprint: s.id }).find((t) => t.status === 'done')!.id, {
      estimate: 'XL',
    });
    const listed = svc.sprints.list(project.id).find((x) => x.id === s.id)!;
    expect(listed.stats).toEqual({
      total: 3,
      done: 1,
      open: 2,
      estimatedMinutes: 150,
      doneMinutes: 120,
      unestimated: 1,
    });
    expect(svc.sprints.velocity(project.id).sprints[0]!.doneMinutes).toBe(120);
  });

  it('move: carries the open tasks into a planned sprint of the same project', () => {
    const { project, actor, s, next, open1, open2 } = plan();
    const res = svc.sprints.complete(s.id, { openTasks: 'move', toSprintId: next.id }, actor);
    expect(res.moved.sort()).toEqual([open1.id, open2.id].sort());
    expect(res.sprint.completedStats).toMatchObject({ carriedOver: 2, openTasks: 'move', toSprintId: next.id });
    expect(svc.tasks.mustGet(open2.id).sprintId).toBe(next.id);
    expect(sprintUpdates(open2.id)).toEqual([{ from: s.id, to: next.id }]);
    expect(sprintActivity(project.id).at(-1)).toEqual([
      'sprint.completed',
      expect.objectContaining({ moved: 2, toSprint: 'Beta' }),
    ]);
    expect(svc.sprints.list(project.id).find((x) => x.id === next.id)!.stats.total).toBe(2);
  });

  it('rejects a sprint that is not active and a bad move target, writing nothing', () => {
    const { project, s, next } = plan();
    expect(() => svc.sprints.complete(next.id, { openTasks: 'backlog' })).toThrow(
      new ConflictError('Sprint Beta is not active'),
    );
    expect(CompleteSprintInput.safeParse({ openTasks: 'move' }).success).toBe(false);
    expect(() => svc.sprints.complete(s.id, { openTasks: 'move' })).toThrow(InvalidInputError);
    expect(() => svc.sprints.complete(s.id, { openTasks: 'move', toSprintId: 'nope' })).toThrow(NotFoundError);
    expect(() => svc.sprints.complete(s.id, { openTasks: 'move', toSprintId: s.id })).toThrow(
      new ConflictError('Sprint Alpha is not planned'),
    );
    const other = svc.agents.register({ name: 'bob', project: 'other' }).project;
    const foreign = svc.sprints.create(other.id, { name: 'Foreign' });
    expect(() => svc.sprints.complete(s.id, { openTasks: 'move', toSprintId: foreign.id })).toThrow(
      new ConflictError('Sprint Foreign belongs to another project'),
    );
    expect(svc.sprints.mustGet(s.id).state).toBe('active');
    expect(sprintActivity(project.id).some(([type]) => type === 'sprint.completed')).toBe(false);
    expect(() => svc.sprints.complete('nope', { openTasks: 'backlog' })).toThrow(NotFoundError);
  });
});

describe('sprints service: delete', () => {
  it('deletes a planned sprint only and detaches its tasks', () => {
    const { project, actor } = setup();
    const s = svc.sprints.create(project.id, { name: 'Alpha' });
    const live = svc.tasks.create({ projectId: project.id, title: 'live', sprintId: s.id });
    const trashed = svc.tasks.create({ projectId: project.id, title: 'trashed', sprintId: s.id });
    svc.tasks.delete(trashed.id);
    events.length = 0;
    expect(svc.sprints.delete(s.id, actor).name).toBe('Alpha');
    expect(svc.sprints.get(s.id)).toBeNull();
    expect(svc.tasks.mustGet(live.id).sprintId).toBeNull();
    const [type, payload] = sprintActivity(project.id).at(-1)!;
    expect(type).toBe('sprint.deleted');
    expect(payload).toMatchObject({ name: 'Alpha', sprintId: s.id, detachedTasks: 1 });
    expect((payload as { taskIds: string[] }).taskIds.sort()).toEqual([live.id, trashed.id].sort());
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id });

    const empty = svc.sprints.create(project.id, { name: 'Empty' });
    events.length = 0;
    svc.sprints.delete(empty.id);
    expect(events).toContainEqual({ type: 'sprint.changed', projectId: project.id });
    expect(events.some((e) => e.type === 'task.changed')).toBe(false);

    const act = svc.sprints.create(project.id, { name: 'Act' });
    svc.sprints.start(act.id);
    expect(() => svc.sprints.delete(act.id)).toThrow(
      new ConflictError('Sprint Act is active; only a planned sprint can be deleted'),
    );
    expect(() => svc.sprints.delete('nope')).toThrow(NotFoundError);
  });
});

describe('sprints service: upsertByName', () => {
  it('creates, updates by name (case-insensitive), starts on request and refuses a completed sprint', () => {
    const { project, actor } = setup();
    const input = (v: Record<string, unknown>) => SetSprintInput.parse({ projectId: project.id, ...v });
    const c = svc.sprints.upsertByName(input({ name: 'Alpha', goal: 'g' }), actor);
    expect(c.created).toBe(true);
    expect(c.sprint).toMatchObject({ name: 'Alpha', goal: 'g', state: 'planned' });
    const u = svc.sprints.upsertByName(input({ name: 'ALPHA', endDate: '2026-10-20' }), actor);
    expect(u).toMatchObject({
      created: false,
      sprint: { id: c.sprint.id, name: 'Alpha', goal: 'g', endDate: '2026-10-20' },
    });
    const s = svc.sprints.upsertByName(input({ name: 'alpha', start: true }));
    expect(s.sprint.state).toBe('active');
    // Already active: start is a no-op.
    expect(svc.sprints.upsertByName(input({ name: 'Alpha', start: true, goal: null })).sprint).toMatchObject({
      state: 'active',
      goal: null,
    });
    const b = svc.sprints.upsertByName(input({ name: 'Beta' }));
    expect(b.created).toBe(true);
    // Gamma cannot start while Alpha is active: nothing is written (Gamma is not created either).
    expect(() => svc.sprints.upsertByName(input({ name: 'Gamma', start: true }))).toThrow(
      new ConflictError('Sprint Alpha is already active'),
    );
    expect(svc.sprints.getByName(project.id, 'Gamma')).toBeNull();
    svc.sprints.complete(c.sprint.id, { openTasks: 'backlog' });
    expect(() => svc.sprints.upsertByName(input({ name: 'Alpha', goal: 'x' }))).toThrow(
      new ConflictError('Sprint Alpha is completed (read-only)'),
    );
    expect(() => SetSprintInput.parse({ projectId: project.id, name: 'backlog' })).toThrow();
  });

  it('sets, keeps and clears capacityHours', () => {
    const { project, actor } = setup();
    const input = (v: Record<string, unknown>) => SetSprintInput.parse({ projectId: project.id, ...v });
    expect(svc.sprints.upsertByName(input({ name: 'Cap', capacityHours: 40 }), actor).sprint.capacityHours).toBe(40);
    expect(svc.sprints.upsertByName(input({ name: 'cap', goal: 'g' }), actor).sprint.capacityHours).toBe(40);
    expect(svc.sprints.upsertByName(input({ name: 'cap', capacityHours: 12.5 }), actor).sprint.capacityHours).toBe(
      12.5,
    );
    expect(
      svc.sprints.upsertByName(input({ name: 'cap', capacityHours: null }), actor).sprint.capacityHours,
    ).toBeNull();
    expect(
      svc.sprints.upsertByName(input({ name: 'NoCap', capacityHours: null }), actor).sprint.capacityHours,
    ).toBeNull();
    expect(() => input({ name: 'x', capacityHours: 0 })).toThrow();
    expect(() => input({ name: 'x', capacityHours: 10001 })).toThrow();
  });
});

describe('sprints service: velocity', () => {
  it('lists completed sprints oldest -> newest from their snapshots and averages the newest 3', () => {
    const { project } = setup();
    expect(svc.sprints.velocity(project.id)).toEqual({ sprints: [], averageDoneMinutes: null, averageDone: null });
    const doneMinutes = [30, 120, 480, 1440];
    doneMinutes.forEach((estimate, i) => {
      const s = svc.sprints.create(project.id, { name: `S${i + 1}` });
      svc.tasks.create({ projectId: project.id, title: `t${i}`, sprintId: s.id, status: 'done', estimate });
      svc.tasks.create({ projectId: project.id, title: `open${i}`, sprintId: s.id, estimate: 'S' });
      svc.sprints.start(s.id);
      svc.sprints.complete(s.id, { openTasks: 'backlog' });
      setCompletedAt(s.id, `2026-0${i + 1}-15T00:00:00.000Z`);
    });
    const v = svc.sprints.velocity(project.id);
    expect(v.sprints.map((p) => [p.name, p.done, p.total, p.doneMinutes, p.estimatedMinutes])).toEqual([
      ['S1', 1, 2, 30, 60],
      ['S2', 1, 2, 120, 150],
      ['S3', 1, 2, 480, 510],
      ['S4', 1, 2, 1440, 1470],
    ]);
    expect(v.averageDoneMinutes).toBe(Math.round((120 + 480 + 1440) / 3));
    expect(v.averageDone).toBe(1);
    expect(() => svc.sprints.velocity('nope')).toThrow(NotFoundError);
  });
});

describe('sprint date helpers', () => {
  it('addDays and daysLeftUtc (today and the end day included, never negative)', () => {
    expect(addDays('2026-10-13', 13)).toBe('2026-10-26');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    const at = Date.parse('2026-10-13T23:59:00.000Z');
    expect(daysLeftUtc('2026-10-26', at)).toBe(14);
    expect(daysLeftUtc('2026-10-13', at)).toBe(1);
    expect(daysLeftUtc('2026-10-12', at)).toBe(0);
  });
});
