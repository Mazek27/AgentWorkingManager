import type { ServerEvent } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
      {
        name: 'Deps',
        cron: '0 9 * * 1',
        timezone: 'Europe/Warsaw',
        title: 'Dependency update',
        template: 'CHORE',
        milestone: 'q4',
      },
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
    expect(act).toMatchObject({
      taskId: null,
      agentName: 'alice',
      payload: { name: 'Deps', cron: '0 9 * * 1', timezone: 'Europe/Warsaw', enabled: true },
    });
    expect(events).toContainEqual({ type: 'schedule.changed', projectId: project.id });
  });

  it('defaults to UTC and enabled; a disabled schedule has no next run', () => {
    const { project } = setup();
    expect(svc.schedules.create(project.id, { name: 'a', cron: '@daily', title: 'A' })).toMatchObject({
      timezone: 'UTC',
      enabled: true,
      nextRunAt: '2026-10-10T00:00:00.000Z',
    });
    expect(
      svc.schedules.create(project.id, { name: 'b', cron: '@daily', title: 'B', enabled: false }).nextRunAt,
    ).toBeNull();
  });

  it('names are unique per project case-insensitively; unknown template / milestone / project are NotFound', () => {
    const { project } = setup();
    svc.schedules.create(project.id, { name: 'Deps', cron: '@daily', title: 'A' });
    expect(() => svc.schedules.create(project.id, { name: 'deps', cron: '@daily', title: 'A' })).toThrow(ConflictError);
    expect(() => svc.schedules.create(project.id, { name: 'x', cron: '@daily', title: 'A', template: 'nope' })).toThrow(
      'Template not found: nope (none defined)',
    );
    expect(() =>
      svc.schedules.create(project.id, { name: 'x', cron: '@daily', title: 'A', milestone: 'nope' }),
    ).toThrow(NotFoundError);
    expect(() => svc.schedules.create('nope', { name: 'x', cron: '@daily', title: 'A' })).toThrow(
      'Project not found: nope',
    );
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
    expect(() => svc.schedules.upsertByName({ projectId: project.id, name: 'Deps', title: 'A' })).toThrow(
      InvalidInputError,
    );
    const made = svc.schedules.upsertByName(
      { projectId: project.id, name: 'Deps', cron: '@weekly', title: 'A', description: 'Bump' },
      actor,
    );
    expect(made).toMatchObject({ created: true, schedule: { name: 'Deps', description: 'Bump' } });
    const upd = svc.schedules.upsertByName({ projectId: project.id, name: 'DEPS', description: null }, actor);
    expect(upd).toMatchObject({ created: false, schedule: { name: 'Deps', description: null, cron: '@weekly' } });
    expect(() => svc.schedules.deleteByName(project.id, 'nope')).toThrow('Schedule not found: nope (available: Deps)');
    expect(svc.schedules.deleteByName(project.id, 'deps', actor).name).toBe('Deps');
    expect(svc.schedules.list(project.id)).toEqual([]);
    expect(svc.activity.listForProject(project.id, 5)[0]).toMatchObject({
      type: 'schedule.deleted',
      payload: { name: 'Deps' },
    });
  });

  it('deleting the template or milestone keeps the schedule without it', () => {
    const { project } = setup();
    const tpl = svc.templates.create(project.id, { name: 'chore', subtasks: ['x'] });
    const ms = svc.milestones.create(project.id, { name: 'Q4' });
    const s = svc.schedules.create(project.id, {
      name: 'Deps',
      cron: '@daily',
      title: 'A',
      template: 'chore',
      milestone: 'Q4',
    });
    svc.templates.delete(tpl.id);
    svc.milestones.delete(ms.id);
    expect(svc.schedules.mustGet(s.id)).toMatchObject({
      templateId: null,
      template: null,
      milestoneId: null,
      milestone: null,
    });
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
      payload: {
        title: 'Dependency update 2026-10-12',
        template: 'chore',
        milestone: 'Q4',
        scheduleId: s.id,
        schedule: 'Deps',
        scheduleRun: 'auto',
      },
    });
    expect(created[0]!.schedule).toMatchObject({
      lastRunAt: '2026-10-12T07:00:20.000Z',
      lastTaskId: task.id,
      nextRunAt: '2026-10-19T07:00:00.000Z',
    });
    expect(events).toContainEqual({ type: 'schedule.changed', projectId: project.id });
    expect(events).toContainEqual({ type: 'task.changed', projectId: project.id, taskId: task.id, status: 'todo' });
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
    expect(t1.activity.find((a) => a.type === 'task.created')).toMatchObject({
      agentName: 'alice',
      payload: { scheduleId: s.id, scheduleRun: 'manual' },
    });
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
    // Rolled back: still due, with the failure recorded.
    expect(svc.schedules.mustGet(b.id)).toMatchObject({
      lastRunAt: null,
      nextRunAt: '2026-10-10T09:00:00.000Z',
      consecutiveFailures: 1,
      lastError: 'boom',
      lastFailedAt: '2026-10-10T10:00:00.000Z',
    });
  });

  it('retries a failing schedule after a doubling backoff, resets on success, and disables it after 10 failures in a row', () => {
    const { project } = setup();
    const s = svc.schedules.create(project.id, { name: 'b', cron: '*/5 * * * *', title: 'B' });
    const create = svc.tasks.create;
    let failing = true;
    svc.tasks.create = (input, actor, opts) => {
      if (failing) throw new Error('boom');
      return create(input, actor, opts);
    };
    try {
      let t = at('2026-10-10T10:00:00.000Z').getTime();
      const tick = (ms = 0) => {
        t += ms;
        return svc.schedules.runDue(new Date(t));
      };
      expect(tick().failed).toMatchObject([{ failures: 1, disabled: false }]);
      // Backoff 1 min: nothing before it, the retry after it.
      expect(tick(59_000)).toEqual({ created: [], failed: [] });
      expect(tick(1_000).failed).toMatchObject([{ failures: 2 }]);
      // 2 min, then 4 min.
      expect(tick(119_000)).toEqual({ created: [], failed: [] });
      expect(tick(1_000).failed).toMatchObject([{ failures: 3 }]);
      expect(tick(4 * 60_000).failed).toMatchObject([{ failures: 4 }]);
      // A success resets the count.
      failing = false;
      expect(tick(8 * 60_000).created).toHaveLength(1);
      expect(svc.schedules.mustGet(s.id)).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
        lastFailedAt: null,
      });

      failing = true;
      events.length = 0;
      let last;
      for (let i = 1; i <= 10; i++) {
        last = tick(60 * 60_000).failed[0];
        expect(last).toMatchObject({ failures: i, disabled: i === 10 });
      }
      expect(svc.schedules.mustGet(s.id)).toMatchObject({
        enabled: false,
        nextRunAt: null,
        consecutiveFailures: 10,
        lastError: 'boom',
      });
      const act = svc.activity.listForProject(project.id, 5).find((a) => a.type === 'schedule.disabled');
      expect(act).toMatchObject({ agentId: null, taskId: null, payload: { name: 'b', failures: 10, error: 'boom' } });
      expect(events).toContainEqual({ type: 'schedule.changed', projectId: project.id });
      expect(tick(60 * 60_000)).toEqual({ created: [], failed: [] });

      // Re-enabling starts afresh.
      failing = false;
      expect(svc.schedules.update(s.id, { enabled: true })).toMatchObject({
        enabled: true,
        consecutiveFailures: 0,
        lastError: null,
      });
    } finally {
      svc.tasks.create = create;
    }
  });

  it('copies the schedule labels (live ones, by id) onto each task, together with the template labels', () => {
    const { project, actor } = setup();
    svc.labels.create(project.id, { name: 'chore' });
    const bug = svc.labels.create(project.id, { name: 'bug' });
    svc.labels.create(project.id, { name: 'tpl' });
    svc.templates.create(project.id, { name: 'steps', subtasks: ['x'], labels: ['tpl'] });
    const s = svc.schedules.create(
      project.id,
      { name: 'd', cron: '0 9 * * *', title: 'Daily', template: 'steps', labels: ['CHORE', 'bug'] },
      actor,
    );
    expect(s.labels).toEqual(['chore', 'bug']);
    const t1 = svc.tasks.mustGet(svc.schedules.runDue(at('2026-10-10T09:00:00.000Z')).created[0]!.taskId);
    expect(t1.labels.map((l) => l.name).sort()).toEqual(['bug', 'chore', 'tpl']);
    // A rename shows through; a deleted label is skipped.
    svc.labels.update(bug.id, { name: 'defect' });
    expect(svc.schedules.mustGet(s.id).labels).toEqual(['chore', 'defect']);
    svc.labels.delete(bug.id);
    expect(svc.schedules.mustGet(s.id).labels).toEqual(['chore']);
    const t2 = svc.tasks.mustGet(svc.schedules.runNow(s.id).taskId);
    expect(t2.labels.map((l) => l.name).sort()).toEqual(['chore', 'tpl']);
  });
});

describe('schedules service: labels and time zones', () => {
  it('labels are set on create / update / upsert as a set; unknown names are NotFound; a no-op writes nothing', () => {
    const { project, actor } = setup();
    svc.labels.create(project.id, { name: 'chore' });
    svc.labels.create(project.id, { name: 'ops' });
    expect(() => svc.schedules.create(project.id, { name: 'x', cron: '@daily', title: 'A', labels: ['nope'] })).toThrow(
      'Label not found: nope (available: chore, ops)',
    );
    const s = svc.schedules.create(project.id, { name: 'd', cron: '@daily', title: 'A' });
    expect(s.labels).toEqual([]);
    expect(svc.schedules.update(s.id, { labels: ['ops', 'chore'] }, actor).labels).toEqual(['ops', 'chore']);
    expect(svc.activity.listForProject(project.id, 1)[0]).toMatchObject({
      type: 'schedule.updated',
      payload: { name: 'd', changed: ['labels'] },
    });
    const before = svc.activity.listForProject(project.id, 50).length;
    svc.schedules.update(s.id, { labels: ['CHORE', 'ops'] });
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(before);
    expect(svc.schedules.upsertByName({ projectId: project.id, name: 'D', labels: [] }).schedule.labels).toEqual([]);
    expect(
      svc.schedules.upsertByName({ projectId: project.id, name: 'new', cron: '@daily', title: 'N', labels: ['ops'] })
        .schedule.labels,
    ).toEqual(['ops']);
  });

  it('stores the canonical time zone name', () => {
    const { project } = setup();
    const s = svc.schedules.create(project.id, { name: 'd', cron: '0 9 * * *', title: 'A', timezone: 'europe/warsaw' });
    expect(s.timezone).toBe('Europe/Warsaw');
    expect(svc.schedules.update(s.id, { timezone: 'america/new_york' }).timezone).toBe('America/New_York');
    // The same zone in another spelling is no change.
    const before = svc.activity.listForProject(project.id, 50).length;
    svc.schedules.update(s.id, { timezone: 'AMERICA/NEW_YORK' });
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(before);
  });

  it('rejects schedule + template labels over the per-task max on create and on update (template or labels)', () => {
    const { project } = setup();
    const names = Array.from({ length: 12 }, (_, i) => `l${i}`);
    for (const name of names) svc.labels.create(project.id, { name });
    svc.templates.create(project.id, { name: 'tpl', subtasks: ['x'], labels: names.slice(0, 5) });
    svc.templates.create(project.id, { name: 'other', subtasks: ['x'], labels: names.slice(8, 12) });
    const msg = "Too many labels (max 10) including the template's";
    // 6 own + 5 template = 11 distinct.
    const tooMany = { name: 'x', cron: '@daily', title: 'A', template: 'tpl', labels: names.slice(5, 11) };
    expect(() => svc.schedules.create(project.id, tooMany)).toThrow(ConflictError);
    expect(() => svc.schedules.create(project.id, tooMany)).toThrow(msg);
    // Overlap is counted once: 10 own (incl. the template's 5) + the template's = 10 distinct.
    const s = svc.schedules.create(project.id, {
      name: 'ok',
      cron: '@daily',
      title: 'A',
      template: 'tpl',
      labels: names.slice(0, 10),
    });
    expect(s.labels).toHaveLength(10);
    // Switching to a template whose labels push the union over the max.
    expect(() => svc.schedules.update(s.id, { template: 'other' })).toThrow(msg);
    expect(svc.schedules.mustGet(s.id).template).toBe('tpl');
    // Growing the own set.
    const t = svc.schedules.create(project.id, { name: 't', cron: '@daily', title: 'A', template: 'tpl' });
    expect(() => svc.schedules.update(t.id, { labels: names.slice(5, 11) })).toThrow(msg);
    expect(svc.schedules.update(t.id, { labels: names.slice(5, 10) }).labels).toHaveLength(5);
    // Dropping the template makes room.
    expect(svc.schedules.update(t.id, { template: null, labels: names.slice(0, 10) }).labels).toHaveLength(10);
  });

  it('an edit to template, labels, milestone, cron or time zone resets the failure bookkeeping; other edits keep it', () => {
    const { project } = setup();
    svc.labels.create(project.id, { name: 'ops' });
    svc.templates.create(project.id, { name: 'tpl', subtasks: ['x'] });
    svc.milestones.create(project.id, { name: 'Q4' });
    const s = svc.schedules.create(project.id, { name: 'b', cron: '0 9 * * *', title: 'B' });
    const fail = () =>
      sqlite
        .prepare("UPDATE schedules SET consecutive_failures = 3, last_error = 'boom', last_failed_at = ? WHERE id = ?")
        .run('2026-10-09T09:00:00.000Z', s.id);
    fail();
    expect(svc.schedules.update(s.id, { title: 'B2', description: 'd' })).toMatchObject({
      consecutiveFailures: 3,
      lastError: 'boom',
    });
    const patches = [
      { template: 'tpl' },
      { labels: ['ops'] },
      { milestone: 'Q4' },
      { cron: '0 10 * * *' },
      { timezone: 'Europe/Warsaw' },
    ];
    for (const patch of patches) {
      fail();
      expect(svc.schedules.update(s.id, patch)).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
        lastFailedAt: null,
      });
    }
  });
});
