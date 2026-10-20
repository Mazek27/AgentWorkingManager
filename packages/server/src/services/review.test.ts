import {
  ReviewReportSchema,
  ReviewSettingsSchema,
  SCHEDULE_AUTO_DISABLE_AFTER,
  type ServerEvent,
  SetReviewSettingsInput,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { createServices, type Services } from './index.js';
import { renderReviewMarkdown } from './review-markdown.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
let clockNow: Date;

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-05T08:00:00Z'));
  clockNow = new Date('2026-10-05T08:00:00Z'); // a Monday
  svc = createServices(opened.db, bus, { review: { clock: () => clockNow } });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const at = (iso: string) => {
  vi.setSystemTime(new Date(iso));
  clockNow = new Date(iso);
};
const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { agent, project, actor: { agentId: agent.id } };
};
const settings = (input: Record<string, unknown>) => SetReviewSettingsInput.parse(input);
const kinds = (r: { findings: { items: Array<{ kind: string; taskId: string | null }> } }, kind: string) =>
  r.findings.items.filter((f) => f.kind === kind).map((f) => f.taskId);
const goodTodo = (projectId: string, title: string) =>
  svc.tasks.create({ projectId, title, description: 'Well described', subtasks: ['one', 'two'] });

describe('review.build', () => {
  it('flags each rule and ignores done, in-review, archived and deleted tasks', () => {
    const { agent, project } = setup();
    const bob = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
    at('2026-09-20T09:00:00Z');
    const stale = goodTodo(project.id, 'Refactor the importer');
    svc.tasks.claim(stale.id, agent.id);
    const orphan = goodTodo(project.id, 'Write the exporter');
    svc.tasks.claim(orphan.id, bob.id);
    const asked = goodTodo(project.id, 'Pick a chart library');
    svc.questions.ask(asked.id, { question: 'Recharts or visx?' }, { agentId: agent.id });
    const doneOld = goodTodo(project.id, 'Shipped thing');
    svc.tasks.claim(doneOld.id, agent.id);
    svc.tasks.update(doneOld.id, { status: 'done' });
    const reviewed = goodTodo(project.id, 'Waiting for review');
    svc.tasks.claim(reviewed.id, agent.id);
    sqlite.prepare("UPDATE tasks SET status = 'in_review' WHERE id = ?").run(reviewed.id);
    const archived = svc.tasks.create({ projectId: project.id, title: 'Archived thin todo' });
    sqlite.prepare('UPDATE tasks SET archived_at = ? WHERE id = ?').run('2026-09-21T00:00:00.000Z', archived.id);
    const deleted = svc.tasks.create({ projectId: project.id, title: 'Deleted thin todo' });
    svc.tasks.delete(deleted.id);
    svc.milestones.create(project.id, { name: 'v1', dueDate: '2026-10-01' });
    svc.milestones.create(project.id, { name: 'v0', dueDate: '2026-09-01' }); // overdue but empty
    at('2026-10-04T09:00:00Z');
    const thin = svc.tasks.create({
      projectId: project.id,
      title: 'Thin todo',
      subtasks: ['only one'],
      milestone: 'v1',
    });
    const dupOld = goodTodo(project.id, 'Add dark mode to the settings page');
    at('2026-10-05T07:00:00Z');
    const dupNew = goodTodo(project.id, 'feat: add dark mode to settings page');
    sqlite.prepare('UPDATE agents SET stale_at = ? WHERE id = ?').run('2026-10-03T12:00:00.000Z', bob.id);
    at('2026-10-05T08:00:00Z');

    const r = ReviewReportSchema.parse(svc.review.build(project.id));
    expect(r.settings).toEqual({ staleDays: 3, questionDays: 2, minSteps: 2, duplicateThreshold: 0.8 });
    expect(kinds(r, 'stale_in_progress')).toEqual([stale.id]);
    expect(kinds(r, 'orphaned')).toEqual([orphan.id]);
    expect(kinds(r, 'old_question')).toEqual([asked.id]);
    expect(kinds(r, 'thin_todo')).toEqual([thin.id]);
    expect(r.findings.items.find((f) => f.kind === 'thin_todo')!.detail).toBe('no description, 1 step (min 2)');
    const dup = r.findings.items.find((f) => f.kind === 'duplicate_title')!;
    expect(dup).toMatchObject({
      taskId: dupNew.id,
      otherTaskId: dupOld.id,
      otherTitle: 'Add dark mode to the settings page',
    });
    expect(dup.score).toBeGreaterThanOrEqual(0.8);
    const overdue = r.findings.items.filter((f) => f.kind === 'overdue_milestone');
    expect(overdue).toEqual([
      expect.objectContaining({ taskId: null, title: 'v1', detail: 'Due 2026-10-01, 1 open task', ageDays: 4 }),
    ]);
    expect(r.counts).toEqual({
      stale_in_progress: 1,
      thin_todo: 1,
      duplicate_title: 1,
      orphaned: 1,
      old_question: 1,
      overdue_milestone: 1,
    });
    expect(r.total).toBe(6);
    expect(r.findings.total).toBe(6);
    const flagged = r.findings.items.map((f) => f.taskId);
    for (const ignored of [doneOld.id, reviewed.id, archived.id, deleted.id]) expect(flagged).not.toContain(ignored);
    expect(renderReviewMarkdown(r)).toContain('## Stale in progress (1)');
    const key = svc.projects.get(project.id)!.key!;
    const staleFinding = r.findings.items.find((f) => f.kind === 'stale_in_progress')!;
    expect(staleFinding.taskKey).toBe(`${key}-${stale.number}`);
    expect(overdue[0]!.taskKey).toBeUndefined();
  });

  it('applies overrides and stored thresholds; caps each kind at listMax but counts all', () => {
    const { project } = setup();
    for (let i = 0; i < 25; i++)
      svc.tasks.create({ projectId: project.id, title: `Unrelated task number ${i} ${'x'.repeat(i)}` });
    const r = svc.review.build(project.id);
    expect(r.counts.thin_todo).toBe(25);
    expect(r.findings.items.filter((f) => f.kind === 'thin_todo')).toHaveLength(20);
    expect(svc.review.build(project.id, { minSteps: 0 }).counts.thin_todo).toBe(25); // still no description
    svc.review.setSettings(project.id, settings({ enabled: false, staleDays: 10 }));
    expect(svc.review.build(project.id).settings.staleDays).toBe(10);
    expect(svc.review.build(project.id, { staleDays: 1, minSteps: undefined }).settings).toMatchObject({
      staleDays: 1,
      minSteps: 2,
    });
  });

  it('a recent activity keeps an in-progress task fresh; 404 for an unknown project', () => {
    const { agent, project, actor } = setup();
    at('2026-09-20T09:00:00Z');
    const t = goodTodo(project.id, 'Busy task');
    svc.tasks.claim(t.id, agent.id);
    at('2026-10-04T09:00:00Z');
    svc.tasks.addNote(t.id, { text: 'still on it' }, actor);
    at('2026-10-05T08:00:00Z');
    expect(svc.review.build(project.id).counts.stale_in_progress).toBe(0);
    expect(() => svc.review.build('nope')).toThrow(NotFoundError);
  });
});

describe('review settings', () => {
  it('defaults without a row; PUT stores, identical PUT is a no-op; DELETE resets', () => {
    const { project } = setup();
    const defaults = ReviewSettingsSchema.parse(svc.review.getSettings(project.id));
    expect(defaults).toMatchObject({
      enabled: false,
      cron: '0 8 * * 1-5',
      staleDays: 3,
      postMessage: true,
      createdAt: null,
      lastResult: null,
    });
    events = [];
    const saved = svc.review.setSettings(
      project.id,
      settings({ enabled: true, cron: '0 9 * * 1', timezone: 'Europe/Warsaw', staleDays: 5 }),
    );
    expect(saved).toMatchObject({
      enabled: true,
      staleDays: 5,
      timezone: 'Europe/Warsaw',
      nextRunAt: '2026-10-12T07:00:00.000Z',
    });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['review.changed', 'project.changed']));
    const count = () => svc.activity.listForProject(project.id, 100).filter((a) => a.type === 'project.updated').length;
    expect(count()).toBe(1);
    events = [];
    svc.review.setSettings(
      project.id,
      settings({ enabled: true, cron: '0 9 * * 1', timezone: 'Europe/Warsaw', staleDays: 5 }),
    );
    expect(count()).toBe(1);
    expect(events).toEqual([]);
    expect(svc.review.setSettings(project.id, settings({ enabled: false })).nextRunAt).toBeNull();
    svc.review.clearSettings(project.id);
    expect(svc.review.getSettings(project.id).createdAt).toBeNull();
    expect(count()).toBe(3);
    svc.review.clearSettings(project.id); // no-op
    expect(count()).toBe(3);
    expect(() => svc.review.getSettings('nope')).toThrow(NotFoundError);
  });
});

describe('review.runNow', () => {
  it('stores the result, posts one message as AWM and records review.run', () => {
    const { project, actor } = setup();
    svc.tasks.create({ projectId: project.id, title: 'Thin' });
    events = [];
    const { report, messageId } = svc.review.runNow(project.id, actor);
    expect(report.total).toBe(1);
    expect(messageId).toBeTruthy();
    const msg = svc.messages.listForProject(project.id, 10).find((m) => m.id === messageId)!;
    expect(msg).toMatchObject({ fromAgentId: null, fromUserId: null, fromName: 'AWM' });
    expect(msg.text).toMatch(/^Board review: 1 finding \(1 thin todo\)/);
    const run = svc.activity.listForProject(project.id, 50).find((a) => a.type === 'review.run')!;
    expect(run.payload).toMatchObject({ total: 1, scheduleRun: 'manual', messageId });
    expect(events.map((e) => e.type)).toContain('review.changed');
    const s = svc.review.getSettings(project.id);
    expect(s).toMatchObject({ enabled: false, lastRunAt: '2026-10-05T08:00:00.000Z' });
    expect(s.lastResult?.total).toBe(1);
  });

  it('posts nothing without findings or with postMessage off', () => {
    const { project } = setup();
    expect(svc.review.runNow(project.id).messageId).toBeNull();
    svc.tasks.create({ projectId: project.id, title: 'Thin' });
    svc.review.setSettings(project.id, settings({ enabled: false, postMessage: false }));
    expect(svc.review.runNow(project.id).messageId).toBeNull();
    expect(svc.messages.listForProject(project.id, 10)).toHaveLength(0);
  });
});

describe('review.runDue', () => {
  it('runs a due review once (catch-up), advances nextRunAt and skips disabled ones', () => {
    const { project } = setup();
    svc.tasks.create({ projectId: project.id, title: 'Thin' });
    svc.review.setSettings(project.id, settings({ enabled: true, cron: '0 9 * * *' }));
    expect(svc.review.runDue(new Date('2026-10-05T08:30:00Z')).ran).toEqual([]);
    at('2026-10-07T10:00:00Z'); // two runs missed
    const r = svc.review.runDue();
    expect(r.ran).toEqual([{ projectId: project.id, total: 1, messageId: expect.any(String) }]);
    expect(svc.review.getSettings(project.id)).toMatchObject({
      lastRunAt: '2026-10-07T10:00:00.000Z',
      nextRunAt: '2026-10-08T09:00:00.000Z',
    });
    expect(svc.activity.listForProject(project.id, 50).find((a) => a.type === 'review.run')!.payload).toMatchObject({
      scheduleRun: 'auto',
    });
    expect(svc.review.runDue().ran).toEqual([]);
    svc.review.setSettings(project.id, settings({ enabled: false, cron: '0 9 * * *' }));
    at('2026-10-09T10:00:00Z');
    expect(svc.review.runDue().ran).toEqual([]);
  });

  it('backs off after a failure and switches the schedule off after SCHEDULE_AUTO_DISABLE_AFTER in a row', () => {
    const { project } = setup();
    svc.tasks.create({ projectId: project.id, title: 'Thin' });
    svc.review.setSettings(project.id, settings({ enabled: true, cron: '* * * * *' }));
    const post = vi.spyOn(svc.messages, 'post').mockImplementation(() => {
      throw new Error('boom');
    });
    at('2026-10-05T08:01:00Z');
    const first = svc.review.runDue();
    expect(first.failed).toEqual([{ projectId: project.id, error: expect.any(Error), failures: 1, disabled: false }]);
    expect(svc.review.getSettings(project.id)).toMatchObject({
      consecutiveFailures: 1,
      lastError: 'boom',
      lastRunAt: null,
    });
    expect(svc.review.runDue().failed).toEqual([]); // backing off
    let t = Date.parse('2026-10-05T08:01:00Z');
    for (let i = 2; i <= SCHEDULE_AUTO_DISABLE_AFTER; i++) {
      t += 2 * 3_600_000;
      at(new Date(t).toISOString());
      expect(svc.review.runDue().failed[0]).toMatchObject({ failures: i, disabled: i === SCHEDULE_AUTO_DISABLE_AFTER });
    }
    expect(svc.review.getSettings(project.id)).toMatchObject({ enabled: true, nextRunAt: null });
    expect(
      svc.activity.listForProject(project.id, 50).find((a) => a.type === 'review.disabled')!.payload,
    ).toMatchObject({
      failures: SCHEDULE_AUTO_DISABLE_AFTER,
      error: 'boom',
    });
    post.mockRestore();
    // Saving again re-enables and clears the streak.
    expect(svc.review.setSettings(project.id, settings({ enabled: true, cron: '* * * * *' }))).toMatchObject({
      consecutiveFailures: 0,
      nextRunAt: expect.any(String),
    });
  });
});
