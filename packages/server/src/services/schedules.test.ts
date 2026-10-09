import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@awm/shared';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
/** The schedules' clock (nextRunAt on create / update, "run now"). */
let clockNow: Date;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  clockNow = new Date('2026-10-09T10:00:00.000Z'); // a Friday
  svc = createServices(opened.db, bus, { schedules: { clock: () => clockNow } });
});

afterEach(() => {
  sqlite.close();
});

const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { agent, project, actor: { agentId: agent.id } };
};
const at = (iso: string) => new Date(iso);

describe('schedules service: config', () => {
  it('create stores the schedule with its next run, records schedule.created and emits schedule.changed', () => {
    const { project, actor } = setup();
    svc.templates.create(project.id, { name: 'chore', subtasks: ['Update', 'Test'] });
    svc.milestones.create(project.id, { name: 'Q4' });
    events.length = 0;
    const s = svc.schedules.create(
      project.id,
      { name: 'Deps', cron: '0 9 * * 1', timezone: 'Europe/Warsaw', title: 'Dependency update', template: 'CHORE', milestone: 'q4' },
      actor,
    );
    expect(s).toMatchObject({
      projectId: project.id,
      name: 'Deps',
      cron: '0 9 * * 1',
      timezone: 'Europe/Warsaw',
      title: 'Dependency update',
      description: null,
      template: 'chore',
      milestone: 'Q4',
      enabled: true,
      lastRunAt: null,
      lastTaskId: null,
      // Monday 2026-10-12 09:00 CEST.
      nextRunAt: '2026-10-12T07:00:00.000Z',
    });
    expect(svc.schedules.list(project.id).map((x) => x.name)).toEqual(['Deps']);
    const act = svc.activity.listForProject(project.id, 5).find((a) => a.type === 'schedule.created');
    expect(act).toMatchObject({ taskId: null, agentName: 'alice', payload: { name: 'Deps', cron: '0 9 * * 1', timezone: 'Europe/Warsaw', enabled: true } });
    expect(events).toContainEqual({ type: 'schedule.changed', projectId: project.id });
  });

  it('defaults to UTC and enabled; a disabled schedule has no next run', () => {
    const { project } = setup();
    expect(svc.schedules.create(project.id, { name: 'a', cron: '@daily', title: 'A' })).toMatchObject({
      timezone: 'UTC',
      enabled: true,
      nextRunAt: '2026-10-10T00:00:00.000Z',
    });
    expect(svc.schedules.create(project.id, { name: 'b', cron: '@daily', title: 'B', enabled: false }).nextRunAt).toBeNull();
  });

  it('names are unique per project case-insensitively; unknown template / milestone / project are NotFound', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'Deps', cron: '@daily', title: 'A' });
    expect(() => svc.schedules.create(project.id, { name: 'deps', cron: '@daily', title: 'A' })).toThrow(ConflictError);
    expect(() => svc.schedules.create(project.id, { name: 'x', cron: '@daily', title: 'A', template: 'nope' })).toThrow(
      'Template not found: nope (none defined)',
    );
    expect(() => svc.schedules.create(project.id, { name: 'x', cron: '@daily', title: 'A', milestone: 'nope' })).toThrow(NotFoundError);
    expect(() => svc.schedules.create('nope', { name: 'x', cron: '@daily', title: 'A' })).toThrow('Project not found: nope');
    const other = svc.schedules.create(project.id, { name: 'Other', cron: '@daily', title: 'B' });
    expect(() => svc.schedules.update(other.id, { name: 'DEPS' })).toThrow('Schedule name already exists: DEPS');
  });

  it('update diffs fields, recomputes nextRunAt on cron / time zone / enabled changes, and a no-op writes nothing', () => {
    const { project } = setup();
    svc.templates.create(project.id, { name: 'chore', subtasks: ['x'] });
    const s = svc.schedules.create(project.id, { name: 'Deps', cron: '0 9 * * *', title: 'A', template: 'chore' });
    expect(s.nextRunAt).toBe('2026-10-10T09:00:00.000Z');
    clockNow = at('2026-10-09T12:00:00.000Z');
    const moved = svc.schedules.update(s.id, { cron: '0 13 * * *', timezone: 'Europe/Warsaw', template: null });
    expect(moved).toMatchObject({ cron: '0 13 * * *', timezone: 'Europe/Warsaw', template: null, templateId: null });
    // 13:00 CEST today = 11:00Z, already past at 12:00Z -> tomorrow.
    expect(moved.nextRunAt).toBe('2026-10-10T11:00:00.000Z');
    const changed = svc.activity.listForProject(project.id, 5).find((a) => a.type === 'schedule.updated');
    expect(changed?.payload).toEqual({ name: 'Deps', changed: ['cron', 'timezone', 'template'] });

    expect(svc.schedules.update(s.id, { enabled: false }).nextRunAt).toBeNull();
    clockNow = at('2026-10-11T12:00:00.000Z');
    expect(svc.schedules.update(s.id, { enabled: true }).nextRunAt).toBe('2026-10-12T11:00:00.000Z');
    // A title change does not move the next run.
    clockNow = at('2026-10-30T00:00:00.000Z');
    expect(svc.schedules.update(s.id, { title: 'B' }).nextRunAt).toBe('2026-10-12T11:00:00.000Z');

    events.length = 0;
    const before = svc.activity.listForProject(project.id, 50).length;
    svc.schedules.update(s.id, { title: 'B', cron: '0 13 * * *', enabled: true });
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(before);
    expect(events).toEqual([]);
  });

  it('upsertByName creates (needing cron and title) or updates; deleteByName lists the available names', () => {
    const { project, actor } = setup();
    expect(() => svc.schedules.upsertByName({ projectId: project.id, name: 'Deps', title: 'A' })).toThrow(InvalidInputError);
    const made = svc.schedules.upsertByName({ projectId: project.id, name: 'Deps', cron: '@weekly', title: 'A', description: 'Bump' }, actor);
    expect(made).toMatchObject({ created: true, schedule: { name: 'Deps', description: 'Bump' } });
    const upd = svc.schedules.upsertByName({ projectId: project.id, name: 'DEPS', description: null }, actor);
    expect(upd).toMatchObject({ created: false, schedule: { name: 'Deps', description: null, cron: '@weekly' } });
    expect(() => svc.schedules.deleteByName(project.id, 'nope')).toThrow('Schedule not found: nope (available: Deps)');
    expect(svc.schedules.deleteByName(project.id, 'deps', actor).name).toBe('Deps');
    expect(svc.schedules.list(project.id)).toEqual([]);
    expect(svc.activity.listForProject(project.id, 5)[0]).toMatchObject({ type: 'schedule.deleted', payload: { name: 'Deps' } });
  });

  it('deleting the template or milestone keeps the schedule without it', () => {
    const { project } = setup();
    const tpl = svc.templates.create(project.id, { name: 'chore', subtasks: ['x'] });
    const ms = svc.milestones.create(project.id, { name: 'Q4' });
    const s = svc.schedules.create(project.id, { name: 'Deps', cron: '@daily', title: 'A', template: 'chore', milestone: 'Q4' });
    svc.templates.delete(tpl.id);
    svc.milestones.delete(ms.id);
    expect(svc.schedules.mustGet(s.id)).toMatchObject({ templateId: null, template: null, milestoneId: null, milestone: null });
  });
});

describe('schedules service: runs', () => {
  it('runDue creates the task (dated title, description, template steps, milestone) and moves nextRunAt', () => {
    const { project } = setup();
    svc.templates.create(project.id, { name: 'chore', subtasks: ['Update', 'Test'] });
    svc.milestones.create(project.id, { name: 'Q4' });
    const s = svc.schedules.create(project.id, {
      name: 'Deps',
      cron: '0 9 * * 1',
      timezone: 'Europe/Warsaw',
      title: 'Dependency update',
      description: 'Bump the deps',
      template: 'chore',
      milestone: 'Q4',
    });
    // Not due yet.
    expect(svc.schedules.runDue(at('2026-10-12T06:59:59.000Z'))).toEqual({ created: [], failed: [] });
    events.length = 0;
    const { created, failed } = svc.schedules.runDue(at('2026-10-12T07:00:20.000Z'));
    expect(failed).toEqual([]);
    expect(created).toHaveLength(1);
    const task = svc.tasks.mustGet(created[0]!.taskId);
    expect(task).toMatchObject({
      title: 'Dependency update 2026-10-12',
      description: 'Bump the deps',
      status: 'todo',
      assignedAgentId: null,
      milestoneId: s.milestoneId,
      blockedBy: [],
    });
    expect(task.subtasks.map((x) => x.title)).toEqual(['Update', 'Test']);
    expect(task.activity.find((a) => a.type === 'task.created')).toMatchObject({
      agentId: null,
      payload: { title: 'Dependency update 2026-10-12', template: 'chore', milestone: 'Q4', scheduleId: s.id, schedule: 'Deps', scheduleRun: 'auto' },
    });
    expect(created[0]!.schedule).toMatchObject({
      lastRunAt: '2026-10-12T07:00:20.000Z',
      lastTaskId: task.id,
      nextRunAt: '2026-10-19T07:00:00.000Z',
    });
    expect(events).toContainEqual({ type: 'schedule.changed', projectId: project.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id });
    // Already run: the same tick again creates nothing.
    expect(svc.schedules.runDue(at('2026-10-12T07:01:00.000Z')).created).toEqual([]);
  });

  it('dates the title by the scheduled run in the schedule zone, even when the tick comes after midnight', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'late', cron: '59 23 * * *', title: 'Nightly' });
    const { created } = svc.schedules.runDue(at('2026-10-10T00:00:30.000Z'));
    expect(svc.tasks.mustGet(created[0]!.taskId).title).toBe('Nightly 2026-10-09');
  });

  it('blocks the new task on the previous one while that is open, not once it is done or deleted', () => {
    const { project } = setup();
    const s = svc.schedules.create(project.id, { name: 'd', cron: '0 9 * * *', title: 'Daily' });
    const first = svc.schedules.runDue(at('2026-10-10T09:00:00.000Z')).created[0]!.taskId;
    const second = svc.schedules.runDue(at('2026-10-11T09:00:00.000Z')).created[0]!.taskId;
    expect(svc.tasks.mustGet(second).blockedBy).toEqual([first]);
    svc.tasks.update(first, { status: 'done' });
    svc.tasks.update(second, { status: 'done' });
    const third = svc.schedules.runDue(at('2026-10-12T09:00:00.000Z')).created[0]!.taskId;
    expect(svc.tasks.mustGet(third).blockedBy).toEqual([]);
    svc.tasks.delete(third);
    const fourth = svc.schedules.runDue(at('2026-10-13T09:00:00.000Z')).created[0]!.taskId;
    expect(svc.tasks.mustGet(fourth).blockedBy).toEqual([]);
    expect(svc.schedules.mustGet(s.id).lastTaskId).toBe(fourth);
  });

  it('after downtime creates one catch-up task and schedules the next future run (dated by the latest missed run, not replayed)', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'd', cron: '0 9 * * *', title: 'Daily' });
    const { created } = svc.schedules.runDue(at('2026-10-14T12:00:00.000Z'));
    expect(created).toHaveLength(1);
    expect(svc.tasks.mustGet(created[0]!.taskId).title).toBe('Daily 2026-10-14');
    expect(created[0]!.schedule.nextRunAt).toBe('2026-10-15T09:00:00.000Z');
    expect(svc.schedules.runDue(at('2026-10-14T12:01:00.000Z')).created).toEqual([]);
  });

  it('skips disabled schedules and runs every due one, oldest first', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'b', cron: '0 9 * * *', title: 'B' });
    svc.schedules.create(project.id, { name: 'a', cron: '0 8 * * *', title: 'A' });
    svc.schedules.create(project.id, { name: 'off', cron: '0 7 * * *', title: 'Off', enabled: false });
    const { created } = svc.schedules.runDue(at('2026-10-10T10:00:00.000Z'));
    expect(created.map((r) => r.schedule.name)).toEqual(['a', 'b']);
  });

  it('runNow creates a task dated now (also while disabled) and keeps nextRunAt', () => {
    const { project, actor } = setup();
    const s = svc.schedules.create(project.id, { name: 'w', cron: '@weekly', title: 'Weekly', enabled: false });
    const r1 = svc.schedules.runNow(s.id, actor);
    const t1 = svc.tasks.mustGet(r1.taskId);
    expect(t1.title).toBe('Weekly 2026-10-09');
    expect(t1.activity.find((a) => a.type === 'task.created')).toMatchObject({ agentName: 'alice', payload: { scheduleId: s.id, scheduleRun: 'manual' } });
    expect(r1.schedule).toMatchObject({ lastRunAt: '2026-10-09T10:00:00.000Z', lastTaskId: t1.id, nextRunAt: null });
    const r2 = svc.schedules.runNow(s.id);
    expect(svc.tasks.mustGet(r2.taskId).blockedBy).toEqual([t1.id]);
    expect(() => svc.schedules.runNow('nope')).toThrow(NotFoundError);
  });

  it('a failing schedule is reported and the others still run', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'a', cron: '0 8 * * *', title: 'A' });
    const b = svc.schedules.create(project.id, { name: 'b', cron: '0 9 * * *', title: 'B' });
    const create = svc.tasks.create;
    svc.tasks.create = (input, actor, opts) => {
      if (input.title.startsWith('B ')) throw new Error('boom');
      return create(input, actor, opts);
    };
    const { created, failed } = svc.schedules.runDue(at('2026-10-10T10:00:00.000Z'));
    svc.tasks.create = create;
    expect(created.map((r) => r.schedule.name)).toEqual(['a']);
    expect(failed).toMatchObject([{ scheduleId: b.id, name: 'b' }]);
    // Rolled back: still due on the next tick.
    expect(svc.schedules.mustGet(b.id)).toMatchObject({ lastRunAt: null, nextRunAt: '2026-10-10T09:00:00.000Z' });
  });
});
