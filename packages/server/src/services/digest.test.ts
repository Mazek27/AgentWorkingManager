import {
  CreateWebhookInput,
  DIGEST_LIMITS,
  ProjectChangesSchema,
  type ProjectDigest,
  ProjectDigestSchema,
  type ServerEvent,
  SetReviewSettingsInput,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { digestEnvelope } from '../webhooks/envelope.js';
import { renderBody } from '../webhooks/format.js';
import { digestDeliveryData } from './digest.js';
import { mdEscape, renderDigestMarkdown } from './digest-markdown.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];
/** The digest service's clock (settings, runDue default). */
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
  svc = createServices(opened.db, bus, {
    digest: { clock: () => clockNow },
    webhooks: { publicUrl: 'http://awm.test' },
  });
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const setup = () => {
  const { agent, project } = svc.agents.register({ name: 'alice', project: 'demo' });
  return { agent, project, actor: { agentId: agent.id } };
};
const URL = 'https://hooks.example.com/services/T000/B000/secretTokenXYZ1';
const hook = (projectId: string, over: Partial<CreateWebhookInput> = {}) =>
  svc.webhooks.create(
    projectId,
    CreateWebhookInput.parse({ name: 'digest-hook', url: URL, events: ['task.status_changed'], ...over }),
  );
const sqlRows = <T>(sql: string, ...args: unknown[]) => sqlite.prepare(sql).all(...args) as T[];

/** A week of synthetic history in project "demo", all before `2026-10-05T08:00Z`. */
function seedWeek() {
  const { agent, project, actor } = setup();
  const bob = svc.agents.register({ name: 'bob', project: 'demo' }).agent;
  at('2026-09-28T09:00:00Z'); // before the window
  const old = svc.tasks.create({ projectId: project.id, title: 'Old task' });
  svc.tasks.update(old.id, { status: 'done' });
  at('2026-10-01T09:00:00Z');
  const shipped = svc.tasks.create({ projectId: project.id, title: 'Ship login', subtasks: ['api'] });
  svc.tasks.claim(shipped.id, agent.id);
  svc.tasks.addLinks(shipped.id, { commits: ['abc1234', 'def5678'] }, actor);
  at('2026-10-02T09:00:00Z');
  svc.tasks.update(
    shipped.id,
    { status: 'done', summary: { changed: 'Login shipped.', files: [], remaining: 'docs' } },
    actor,
  );
  at('2026-10-03T09:00:00Z');
  const blocked = svc.tasks.create({ projectId: project.id, title: 'Migrate DB', subtasks: ['dump', 'restore'] });
  svc.tasks.claim(blocked.id, bob.id);
  svc.tasks.addNote(blocked.id, { text: 'waiting for the DBA' }, { agentId: bob.id });
  svc.tasks.update(blocked.id, { status: 'blocked' }, { agentId: bob.id });
  const step = svc.tasks.get(blocked.id)!.subtasks[1]!;
  svc.tasks.addNote(blocked.id, { text: 'no staging access', subtaskId: step.id }, { agentId: bob.id });
  svc.subtasks.update(step.id, { status: 'blocked' }, { agentId: bob.id });
  const asked = svc.tasks.create({ projectId: project.id, title: 'Pick a framework' });
  svc.questions.ask(asked.id, { question: 'React or Vue?' }, actor);
  at('2026-10-04T09:00:00Z');
  const orphan = svc.tasks.create({ projectId: project.id, title: 'Abandoned' });
  const carol = svc.agents.register({ name: 'carol', project: 'demo' }).agent;
  svc.tasks.claim(orphan.id, carol.id);
  sqlite.prepare('UPDATE agents SET stale_at = ? WHERE id = ?').run('2026-10-04T12:00:00.000Z', carol.id);
  at('2026-10-05T08:00:00Z');
  return { project, agent, bob, shipped, blocked, step, asked, orphan };
}

describe('digest sprints', () => {
  it('reports the active sprint and the sprints completed in the window', () => {
    const { project } = setup();
    const empty = svc.digest.build(project.id);
    expect(empty.activeSprint).toBeNull();
    expect(empty.completedSprints).toEqual({ total: 0, items: [] });
    at('2026-10-01T09:00:00Z');
    const s1 = svc.sprints.create(project.id, { name: 'S1', startDate: '2026-10-01', endDate: '2026-10-04' });
    svc.sprints.start(s1.id);
    const t = svc.tasks.create({ projectId: project.id, title: 'A', sprintId: s1.id, estimate: 60 });
    svc.tasks.create({ projectId: project.id, title: 'B', sprintId: s1.id });
    svc.tasks.update(t.id, { status: 'done' });
    at('2026-10-04T09:00:00Z');
    svc.sprints.complete(s1.id, { openTasks: 'backlog' });
    const s2 = svc.sprints.create(project.id, { name: 'S2', startDate: '2026-10-05', endDate: '2026-10-06' });
    svc.sprints.start(s2.id);
    at('2026-10-05T08:00:00Z');
    const d = svc.digest.build(project.id);
    expect(ProjectDigestSchema.parse(d)).toEqual(d);
    expect(d.activeSprint).toMatchObject({ name: 'S2', endDate: '2026-10-06', daysLeft: 2 });
    expect(d.completedSprints.total).toBe(1);
    expect(d.completedSprints.items[0]).toMatchObject({ name: 'S1', stats: { done: 1, total: 2, carriedOver: 1 } });
    const md = renderDigestMarkdown(d);
    expect(md).toContain('## Sprint S2');
    expect(md).toContain('ends 2026-10-06 (2 days left): 0/0 tasks, 0h of 0h estimated');
    expect(md).toContain('## Sprints completed (1)');
    expect(md).toContain('**S1** — 1/2 tasks done, 1 carried over');
    expect(md).not.toContain('Nothing to report');
    const old = svc.digest.build(project.id, { since: '2026-01-01', until: '2026-01-02' });
    expect(old.completedSprints.total).toBe(0);
  });
});

describe('digest.changes', () => {
  it('counts the window and the previous window of the same length with the digest numbers', () => {
    const { project } = seedWeek();
    const now = Date.parse('2026-10-05T08:00:00Z');
    const c = svc.digest.changes(project.id, { since: '2026-10-03T08:00:00Z' }, now);
    expect(ProjectChangesSchema.parse(c)).toEqual(c);
    expect(c).toMatchObject({
      projectId: project.id,
      since: '2026-10-03T08:00:00.000Z',
      until: '2026-10-05T08:00:00.000Z',
      previousSince: '2026-10-01T08:00:00.000Z',
    });
    // The shipped task closed on 10-02 (previous window), the question was asked on 10-03 (this one).
    expect(c.done).toEqual({ current: 0, previous: 1 });
    expect(c.newQuestions).toEqual({ current: 1, previous: 0 });
    const d = svc.digest.build(project.id, { since: c.since, until: c.until }, now);
    expect(c.done.current).toBe(d.closed.total);
    expect(c.blocked).toEqual({ current: d.blocked.total, previous: null });
    expect(c.inReview).toEqual({ current: d.inReview.total, previous: null });
    expect(c.orphaned).toEqual({ current: d.orphaned.total, previous: null });
    expect(c.orphaned.current).toBe(1);
    expect(c.costUsd).toEqual({ current: d.costUsd ?? 0, previous: 0 });
    const wide = svc.digest.changes(project.id, { since: '2026-10-01T00:00:00Z' }, now);
    expect(wide.done.current).toBe(1);
  });

  it('defaults to the last 24 hours and rejects a future or too old since', () => {
    const { project } = setup();
    const c = svc.digest.changes(project.id);
    expect(c.until).toBe('2026-10-05T08:00:00.000Z');
    expect(c.since).toBe('2026-10-04T08:00:00.000Z');
    expect(c.previousSince).toBe('2026-10-03T08:00:00.000Z');
    expect(() => svc.digest.changes(project.id, { since: '2026-10-06T00:00:00Z' })).toThrow(InvalidInputError);
    expect(() => svc.digest.changes(project.id, { since: '2026-09-04T00:00:00Z' })).toThrow(InvalidInputError);
    expect(svc.digest.changes(project.id, { since: '2026-09-05T08:00:00Z' }).since).toBe('2026-09-05T08:00:00.000Z');
    expect(() => svc.digest.changes('nope')).toThrow(NotFoundError);
  });
});

describe('digest.build', () => {
  it('reports closed, opened, blocked, questions, orphaned and agents for the window (fixed clock)', () => {
    const { project } = seedWeek();
    const d = svc.digest.build(project.id, { since: '2026-09-29', until: '2026-10-05' });
    ProjectDigestSchema.parse(d);
    expect(d.since).toBe('2026-09-29T00:00:00.000Z');
    expect(d.until).toBe('2026-10-06T00:00:00.000Z'); // date-only until = start of the next day (exclusive)
    expect(d.generatedAt).toBe('2026-10-05T08:00:00.000Z');

    expect(d.closed.total).toBe(1);
    expect(d.closed.items[0]).toMatchObject({
      title: 'Ship login',
      completedAt: '2026-10-02T09:00:00.000Z',
      completedBy: 'alice',
      summary: 'Login shipped.',
      remaining: 'docs',
      commits: 2,
    });
    expect(d.opened.items.map((t) => t.title)).toEqual(['Abandoned', 'Pick a framework', 'Migrate DB', 'Ship login']);
    expect(d.opened.total).toBe(4);

    expect(d.blocked.items.map((b) => [b.title, b.subtaskId ? 'step' : 'task', b.reason, b.agentName])).toEqual([
      ['Migrate DB', 'task', 'waiting for the DBA', 'bob'],
      ['restore', 'step', 'no staging access', 'bob'],
    ]);
    expect(d.blocked.items[1]!.taskTitle).toBe('Migrate DB');
    expect(d.questions.items).toEqual([
      expect.objectContaining({ taskTitle: 'Pick a framework', question: 'React or Vue?', askedBy: 'alice' }),
    ]);
    expect(d.orphaned.items).toEqual([
      expect.objectContaining({ title: 'Abandoned', agentName: 'carol', staleSince: '2026-10-04T12:00:00.000Z' }),
    ]);

    const byName = Object.fromEntries(d.agents.items.map((a) => [a.name, a]));
    expect(byName.alice).toMatchObject({ tasksClosed: 1, commits: 2 });
    expect(byName.alice!.changes).toBeGreaterThan(0);
    expect(byName.bob).toMatchObject({ tasksClosed: 0, commits: 0 });
    expect(d.statusCounts).toEqual({ todo: 1, in_progress: 1, in_review: 0, blocked: 1, done: 2 });
  });

  it('excludes what happened outside the window and defaults to the 7 days before now', () => {
    const { project } = seedWeek();
    const d = svc.digest.build(project.id, { since: '2026-10-02', until: '2026-10-02' });
    expect(d.closed.items.map((t) => t.title)).toEqual(['Ship login']);
    expect(d.opened.total).toBe(0);
    const dflt = svc.digest.build(project.id);
    expect([dflt.since, dflt.until]).toEqual(['2026-09-28T08:00:00.000Z', '2026-10-05T08:00:00.000Z']);
    expect(dflt.closed.total).toBe(2);
  });

  it('caps the lists at DIGEST_LIMITS.listMax and clips long text, total keeps counting', () => {
    const { project } = setup();
    for (let i = 0; i < DIGEST_LIMITS.listMax + 5; i++) svc.tasks.create({ projectId: project.id, title: `Task ${i}` });
    const long = svc.tasks.create({ projectId: project.id, title: 'Long' });
    svc.questions.ask(long.id, { question: 'q'.repeat(1000) });
    clockNow = new Date('2026-10-05T08:00:01Z'); // the window ends before `until` (half-open)
    const d = svc.digest.build(project.id);
    expect(d.opened.total).toBe(DIGEST_LIMITS.listMax + 6);
    expect(d.opened.items).toHaveLength(DIGEST_LIMITS.listMax);
    expect(d.questions.items[0]!.question).toHaveLength(DIGEST_LIMITS.textMax);
    expect(renderDigestMarkdown(d)).toContain('- … and 6 more tasks');
  });

  it('bounds the blocked section: capped list, true total, reasons only for the shown items', () => {
    const { project } = setup();
    for (let i = 0; i < DIGEST_LIMITS.listMax + 3; i++) {
      const t = svc.tasks.create({ projectId: project.id, title: `Stuck ${i}` });
      svc.tasks.addNote(t.id, { text: `old ${i}` });
      svc.tasks.addNote(t.id, { text: `why ${i}` });
      svc.tasks.update(t.id, { status: 'blocked' });
    }
    const d = svc.digest.build(project.id);
    expect(d.blocked.total).toBe(DIGEST_LIMITS.listMax + 3);
    expect(d.blocked.items).toHaveLength(DIGEST_LIMITS.listMax);
    expect(d.blocked.items.every((b) => /^why \d+$/.test(b.reason ?? ''))).toBe(true); // the newest note
    expect(renderDigestMarkdown(d)).toContain('- … and 3 more blocked items');
  });

  it('windows are half-open [since, until): an instant on the edge belongs to exactly one window', () => {
    const { project } = setup();
    at('2026-10-01T00:00:00Z');
    svc.tasks.create({ projectId: project.id, title: 'On the edge' });
    const first = svc.digest.build(project.id, { since: '2026-09-24T00:00:00Z', until: '2026-10-01T00:00:00Z' });
    const second = svc.digest.build(project.id, { since: '2026-10-01T00:00:00Z', until: '2026-10-08T00:00:00Z' });
    expect(first.opened.items.map((t) => t.title)).toEqual([]);
    expect(second.opened.items.map((t) => t.title)).toEqual(['On the edge']);
    expect(first.agents.total + second.agents.total).toBe(0);
    // A date-only until is the whole day (the next midnight, exclusive).
    at('2026-10-02T23:59:59.999Z');
    svc.tasks.create({ projectId: project.id, title: 'Late' });
    const day = svc.digest.build(project.id, { since: '2026-10-02', until: '2026-10-02' });
    expect(day.until).toBe('2026-10-03T00:00:00.000Z');
    expect(day.opened.items.map((t) => t.title)).toEqual(['Late']);
    // since === until is an empty window, not an error.
    expect(
      svc.digest.build(project.id, { since: '2026-10-01T00:00:00Z', until: '2026-10-01T00:00:00Z' }).opened.total,
    ).toBe(0);
  });

  it('a task closed exactly at until is not in that window but in the next one', () => {
    const { project } = setup();
    at('2026-10-03T00:00:00Z');
    const t = svc.tasks.create({ projectId: project.id, title: 'Done on the edge' });
    svc.tasks.update(t.id, { status: 'done' });
    expect(
      svc.digest.build(project.id, { since: '2026-09-26T00:00:00Z', until: '2026-10-03T00:00:00Z' }).closed.total,
    ).toBe(0);
    expect(
      svc.digest.build(project.id, { since: '2026-10-03T00:00:00Z', until: '2026-10-10T00:00:00Z' }).closed.total,
    ).toBe(1);
  });

  it('is read-only (no activity, no events) and rejects since after until / unknown projects', () => {
    const { project } = seedWeek();
    const before = sqlRows('SELECT COUNT(*) AS n FROM activity')[0];
    events.length = 0;
    svc.digest.build(project.id);
    expect(sqlRows('SELECT COUNT(*) AS n FROM activity')[0]).toEqual(before);
    expect(events).toEqual([]);
    expect(() => svc.digest.build(project.id, { since: '2026-10-06', until: '2026-10-01' })).toThrow(InvalidInputError);
    expect(() => svc.digest.build('nope')).toThrow(NotFoundError);
  });

  it('lists tasks in review (review gate): bounded, with the handoff, never as orphaned; Markdown, Slack and Discord show them', () => {
    const { project, agent, actor } = setup();
    svc.projects.update(project.id, { reviewRequired: true });
    const ids: string[] = [];
    for (let i = 0; i < DIGEST_LIMITS.listMax + 2; i++) {
      at(`2026-10-0${1 + (i % 3)}T0${i % 10}:00:00Z`);
      const t = svc.tasks.create({ projectId: project.id, title: `Review ${i}` });
      svc.tasks.claim(t.id, agent.id);
      svc.tasks.update(
        t.id,
        { status: 'in_review', summary: { changed: `Built feature ${i}.`, files: [], remaining: '' } },
        actor,
      );
      ids.push(t.id);
    }
    // The agent goes stale: its tasks in review are finished work, not orphaned.
    sqlite.prepare('UPDATE agents SET stale_at = ? WHERE id = ?').run('2026-10-04T12:00:00.000Z', agent.id);
    at('2026-10-05T08:00:00Z');
    const d = ProjectDigestSchema.parse(svc.digest.build(project.id));
    expect(d.inReview.total).toBe(DIGEST_LIMITS.listMax + 2);
    expect(d.inReview.items).toHaveLength(DIGEST_LIMITS.listMax);
    expect(d.inReview.items[0]).toMatchObject({
      agentName: 'alice',
      summary: expect.stringMatching(/^Built feature \d+\.$/),
    });
    // Longest waiting first.
    const waited = d.inReview.items.map((i) => i.updatedAt);
    expect(waited).toEqual([...waited].sort());
    expect(d.orphaned.total).toBe(0);
    expect(d.statusCounts.in_review).toBe(DIGEST_LIMITS.listMax + 2);

    const md = renderDigestMarkdown(d);
    expect(md).toContain(`## In review (${DIGEST_LIMITS.listMax + 2})`);
    expect(md).toContain(`in review ${DIGEST_LIMITS.listMax + 2}`);
    expect(md).toMatch(/- \*\*Review \d+\*\* — Built feature \d+\. \(alice\), waiting since 2026-10-0\d \d\d:00/);
    expect(md).toContain('- … and 2 more tasks');

    const w = hook(project.id);
    const delivery = svc.digest.sendNow(project.id, { webhookId: w.id });
    const envelope = svc.webhooks.getDelivery(delivery.id).envelope;
    expect(envelope.data).toMatchObject({ counts: { inReview: DIGEST_LIMITS.listMax + 2 } });
    const slack = JSON.parse(renderBody('slack', envelope).body) as { text: string };
    expect(slack.text).toContain(`*In review (${DIGEST_LIMITS.listMax + 2})*`);
    const discord = JSON.parse(renderBody('discord', envelope).body) as { content: string };
    expect(discord.content).toContain(`## In review (${DIGEST_LIMITS.listMax + 2})`);
  });

  it('review gate: closed credit goes to the submitting agent, waiting since = the move to in_review, no blocked steps of reviewed tasks', () => {
    const { project, agent, actor } = setup();
    svc.projects.update(project.id, { reviewRequired: true });
    at('2026-09-30T09:00:00Z');
    const t = svc.tasks.create({ projectId: project.id, title: 'Gated', subtasks: ['step'] });
    svc.tasks.claim(t.id, agent.id);
    at('2026-09-30T10:00:00Z');
    svc.tasks.update(t.id, { status: 'in_review' }, actor); // before the window: alice has no activity in it
    at('2026-10-02T10:00:00Z');
    svc.tasks.update(t.id, { status: 'done' }); // the human approves inside the window
    at('2026-10-01T09:00:00Z');
    const waiting = svc.tasks.create({ projectId: project.id, title: 'Waiting', subtasks: ['flaky'] });
    svc.tasks.claim(waiting.id, agent.id);
    svc.subtasks.update(svc.tasks.get(waiting.id)!.subtasks[0]!.id, { status: 'blocked' }, actor);
    at('2026-10-01T10:00:00Z');
    svc.tasks.update(waiting.id, { status: 'in_review' }, actor);
    at('2026-10-03T10:00:00Z');
    svc.tasks.update(waiting.id, { description: 'edited later' }); // bumps updatedAt
    at('2026-10-05T08:00:00Z');

    const d = ProjectDigestSchema.parse(svc.digest.build(project.id, { since: '2026-10-02', until: '2026-10-04' }));
    expect(d.closed.items).toEqual([
      expect.objectContaining({ title: 'Gated', completedAt: '2026-10-02T10:00:00.000Z', completedBy: 'alice' }),
    ]);
    expect(d.agents.items).toContainEqual({ agentId: agent.id, name: 'alice', changes: 0, tasksClosed: 1, commits: 0 });
    expect(d.inReview.items).toEqual([
      expect.objectContaining({
        title: 'Waiting',
        waitingSince: '2026-10-01T10:00:00.000Z',
        updatedAt: '2026-10-03T10:00:00.000Z',
      }),
    ]);
    expect(renderDigestMarkdown(d)).toContain('waiting since 2026-10-01 10:00');
    expect(d.blocked).toEqual({ total: 0, items: [] });
    // Sent back: the step's blocker shows again.
    svc.tasks.returnFromReview(waiting.id, { comment: 'flaky step' });
    expect(svc.digest.build(project.id).blocked.total).toBe(1);
  });

  it('leaves the review gate out for a project without tasks in review', () => {
    const { project } = seedWeek();
    const d = svc.digest.build(project.id, { since: '2026-09-29', until: '2026-10-05' });
    expect(d.inReview).toEqual({ total: 0, items: [] });
    expect(renderDigestMarkdown(d)).not.toMatch(/in review/i);
  });

  it('ignores trashed and archived tasks in the board sections', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'Gone' });
    svc.tasks.update(t.id, { status: 'blocked' });
    expect(svc.digest.build(project.id).blocked.total).toBe(1);
    svc.tasks.delete(t.id);
    const d = svc.digest.build(project.id);
    expect(d.blocked.total).toBe(0);
    expect(d.opened.total).toBe(0);
  });

  it('embeds the live board review only when the project has review settings (JSON, Markdown, delivery counts)', () => {
    const { project } = setup();
    svc.tasks.create({ projectId: project.id, title: 'Thin *todo*' });
    const without = ProjectDigestSchema.parse(svc.digest.build(project.id));
    expect(without.review).toBeNull();
    expect(renderDigestMarkdown(without)).not.toContain('Board review');
    expect(digestDeliveryData(without).counts.reviewFindings).toBe(0);
    svc.review.setSettings(project.id, SetReviewSettingsInput.parse({ enabled: false }));
    const d = ProjectDigestSchema.parse(svc.digest.build(project.id));
    expect(d.review).toMatchObject({ total: 1, counts: { thin_todo: 1 } });
    const md = renderDigestMarkdown(d);
    expect(md).toContain('## Board review (1)');
    expect(md).toContain('- **Thin \\*todo\\*** (thin todo, 0 d): no description, 0 steps (min 2)');
    expect(digestDeliveryData(d).counts.reviewFindings).toBe(1);
  });

  it('lists overdue open tasks, most overdue first, capped with a true total; Markdown and delivery counts', () => {
    const { project, agent } = setup();
    const mk = (title: string, dueDate?: string) =>
      svc.tasks.create({ projectId: project.id, title, ...(dueDate ? { dueDate } : {}) });
    const a = mk('Late A', '2026-10-01');
    svc.tasks.claim(a.id, agent.id);
    mk('Later B', '2026-10-04');
    mk('Due today', '2026-10-05');
    mk('No date');
    const done = mk('Done late', '2026-09-01');
    svc.tasks.update(done.id, { status: 'done' });
    const archived = mk('Archived late', '2026-09-01');
    svc.tasks.update(archived.id, { status: 'done', archived: true });
    svc.tasks.delete(mk('Trashed late', '2026-09-01').id);
    const d = svc.digest.build(project.id);
    ProjectDigestSchema.parse(d);
    expect(d.overdue).toEqual({
      total: 2,
      items: [
        { taskId: a.id, title: 'Late A', dueDate: '2026-10-01', daysOverdue: 4, agentName: 'alice' },
        expect.objectContaining({ title: 'Later B', daysOverdue: 1, agentName: null }),
      ],
    });
    const md = renderDigestMarkdown(d);
    expect(md).toContain('## Overdue (2)');
    expect(md).toContain('- **Late A** — due 2026-10-01 (4 days overdue) (alice)');
    expect(md).toContain('- **Later B** — due 2026-10-04 (1 day overdue)');
    expect(digestDeliveryData(d).counts.overdue).toBe(2);
    for (let i = 0; i < DIGEST_LIMITS.listMax + 1; i++) mk(`Bulk ${i}`, '2026-09-30');
    const capped = svc.digest.build(project.id).overdue;
    expect(capped.total).toBe(DIGEST_LIMITS.listMax + 3);
    expect(capped.items).toHaveLength(DIGEST_LIMITS.listMax);
    expect(capped.items[0]!.dueDate).toBe('2026-09-30');
  });
});

describe('digest cost', () => {
  it('prices the effort measured in the window and prints one Markdown line only when priced', () => {
    const { project } = setup();
    at('2026-10-01T09:00:00Z');
    const t = svc.tasks.create({ projectId: project.id, title: 'Costly', subtasks: ['a', 'b', 'c'] });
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
    at('2026-09-01T09:00:00Z');
    svc.subtasks.update(c!.id, { effort: { seconds: 1, inputTokens: 1_000_000, model: 'claude-haiku-4-5' } });
    at('2026-10-05T08:00:00Z');
    const digest = svc.digest.build(project.id, { since: '2026-09-29', until: '2026-10-05' });
    expect(ProjectDigestSchema.parse(digest).costUsd).toBe(3.2);
    expect(renderDigestMarkdown(digest)).toContain('**Cost:** ~$3.20');
    const empty = svc.digest.build(project.id, { since: '2026-08-01', until: '2026-08-05' });
    expect(empty.costUsd).toBeNull();
    expect(renderDigestMarkdown(empty)).not.toContain('Cost:');
  });
});

describe('renderDigestMarkdown', () => {
  it('renders sections in order and leaves empty ones out', () => {
    const { project } = seedWeek();
    const md = renderDigestMarkdown(svc.digest.build(project.id, { since: '2026-09-29', until: '2026-10-05' }));
    expect(md.split('\n').filter((l) => l.startsWith('#') || l.startsWith('_'))).toEqual([
      '# demo digest',
      '_2026-09-29 00:00 to 2026-10-06 00:00 UTC_',
      '## Closed (1)',
      '## Opened (4)',
      '## Blocked (2)',
      '## Open questions (1)',
      '## Orphaned (1)',
      '## Agents (3)',
    ]);
    expect(md).toContain('**Board now:** todo 1 · in progress 1 · done 2 · blocked 1');
    expect(md).toContain('- **Ship login** — Login shipped. (by alice, 2 commits) Left: docs');
    expect(md).toContain('- **restore** (step of Migrate DB) — no staging access (bob)');
    expect(md).toContain('- React or Vue? — on **Pick a framework**, asked by alice');
    expect(md).toContain('- **Abandoned** — carol stopped responding 2026-10-04 12:00');
  });

  it('escapes user text so a title cannot break the bold, link or mention', () => {
    const { project } = setup();
    svc.tasks.update(
      svc.tasks.create({ projectId: project.id, title: '**Pwn** [click](http://evil.example) <@123> a_b' }).id,
      { status: 'blocked' },
    );
    clockNow = new Date('2026-10-05T08:00:01Z');
    const md = renderDigestMarkdown(svc.digest.build(project.id));
    expect(md).toContain('- **\\*\\*Pwn\\*\\* \\[click\\](http://evil.example) \\<@123\\> a\\_b**');
    expect(mdEscape('plain text 1.5 (ok)')).toBe('plain text 1.5 (ok)');
    expect(mdEscape('a\\b`c`~d')).toBe('a\\\\b\\`c\\`\\~d');
  });

  it('says so when nothing happened and cuts an over-long report', () => {
    const { project } = setup();
    const empty = svc.digest.build(project.id, { since: '2026-01-01', until: '2026-01-02' });
    expect(renderDigestMarkdown(empty)).toContain('_Nothing to report for this period._');
    const big = {
      ...empty,
      closed: {
        total: 1,
        items: Array.from({ length: 1 }, () => ({ ...base(), title: 'x'.repeat(DIGEST_LIMITS.markdownMax * 2) })),
      },
    };
    const md = renderDigestMarkdown(big);
    expect(md.length).toBeLessThanOrEqual(DIGEST_LIMITS.markdownMax);
    expect(md.endsWith('fetch the full digest from AWM._')).toBe(true);
  });
});

const base = (): ProjectDigest['closed']['items'][number] => ({
  taskId: 't',
  title: 't',
  completedAt: '2026-01-01T00:00:00.000Z',
  completedBy: null,
  summary: null,
  remaining: '',
  commits: 0,
});

describe('digest settings', () => {
  it('validates the webhook (exists, same project), stores the next run, records project.updated, emits project.changed', () => {
    const { project, actor } = setup();
    const other = svc.agents.register({ name: 'x', project: 'other' }).project;
    const w = hook(project.id);
    const foreign = hook(other.id);
    expect(svc.digest.getSettings(project.id)).toBeNull();
    expect(() => svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: foreign.id })).toThrow(
      InvalidInputError,
    );
    expect(() => svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: 'nope' })).toThrow(NotFoundError);
    events.length = 0;
    const s = svc.digest.setSettings(
      project.id,
      { cron: '0 9 * * 1', timezone: 'europe/warsaw' /* stored canonical */, webhookId: w.id },
      actor,
    );
    expect(s).toMatchObject({
      projectId: project.id,
      cron: '0 9 * * 1',
      timezone: 'Europe/Warsaw',
      webhookId: w.id,
      webhookName: 'digest-hook',
      lastRunAt: '2026-10-05T08:00:00.000Z',
      // Monday 2026-10-12 09:00 CEST.
      nextRunAt: '2026-10-12T07:00:00.000Z',
    });
    expect(events.map((e) => e.type)).toContain('project.changed');
    expect(svc.activity.listForProject(project.id, 5)[0]).toMatchObject({
      type: 'project.updated',
      payload: { changed: ['digest'] },
    });

    // Identical call: no-op. Changed cron keeps the window start.
    const n = svc.activity.listForProject(project.id, 50).length;
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w.id });
    expect(svc.activity.listForProject(project.id, 50)).toHaveLength(n);
    clockNow = new Date('2026-10-06T08:00:00Z');
    const again = svc.digest.setSettings(project.id, { cron: '0 8 * * *', webhookId: w.id });
    expect(again).toMatchObject({
      lastRunAt: '2026-10-05T08:00:00.000Z',
      timezone: 'Europe/Warsaw',
      nextRunAt: '2026-10-07T06:00:00.000Z',
    });
  });

  it('is removed by clearSettings and with its webhook; unknown project is 404', () => {
    const { project } = setup();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w.id });
    svc.digest.clearSettings(project.id);
    expect(svc.digest.getSettings(project.id)).toBeNull();
    svc.digest.clearSettings(project.id); // no-op
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w.id });
    svc.webhooks.delete(w.id);
    expect(svc.digest.getSettings(project.id)).toBeNull();
    expect(() => svc.digest.getSettings('nope')).toThrow(NotFoundError);
  });

  it('keeps a notice when the digest webhook is deleted, until dismissed or the schedule is saved again', () => {
    const { project } = setup();
    const w = hook(project.id);
    const other = hook(project.id, { name: 'other' });
    expect(svc.digest.getNotice(project.id)).toBeNull();
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w.id });
    svc.webhooks.delete(other.id); // not the digest's webhook: no notice
    expect(svc.digest.getNotice(project.id)).toBeNull();
    svc.webhooks.delete(w.id);
    expect(svc.digest.getNotice(project.id)).toMatchObject({ reason: 'webhook_deleted', webhookName: 'digest-hook' });
    svc.digest.dismissNotice(project.id);
    expect(svc.digest.getNotice(project.id)).toBeNull();
    svc.digest.dismissNotice(project.id); // no-op
    const w2 = hook(project.id, { name: 'second' });
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w2.id });
    svc.webhooks.delete(w2.id);
    expect(svc.digest.getNotice(project.id)?.webhookName).toBe('second');
    const w3 = hook(project.id, { name: 'third' });
    svc.digest.setSettings(project.id, { cron: '0 9 * * 1', webhookId: w3.id });
    expect(svc.digest.getNotice(project.id)).toBeNull();
    expect(() => svc.digest.getNotice('nope')).toThrow(NotFoundError);
  });
});

describe('digest delivery', () => {
  it('sendNow queues a project.digest delivery to the chosen webhook, whatever its event subscription', () => {
    const { project } = seedWeek();
    const w = hook(project.id, { events: ['question.asked'] });
    const d = svc.digest.sendNow(project.id, { webhookId: w.id, since: '2026-09-29', until: '2026-10-05' });
    expect(d).toMatchObject({ webhookId: w.id, event: 'project.digest', status: 'pending', activityId: null });
    const detail = svc.webhooks.getDelivery(d.id);
    expect(detail.envelope).toMatchObject({
      version: 1,
      event: 'project.digest',
      project: { id: project.id, name: 'demo' },
      url: `http://awm.test/projects/${project.id}`,
      data: {
        since: '2026-09-29T00:00:00.000Z',
        counts: { closed: 1, opened: 4, blocked: 2, openQuestions: 1, orphaned: 1 },
      },
    });
    expect(String(detail.envelope.data.markdown)).toContain('## Closed (1)');
    expect(events.some((e) => e.type === 'webhook.changed' && e.webhookId === w.id)).toBe(true);
  });

  it('sendNow with an explicit since / until reports exactly that window (date-only until = the whole day)', () => {
    const { project } = seedWeek();
    const w = hook(project.id);
    const data = (since: string, until: string) =>
      svc.webhooks.getDelivery(svc.digest.sendNow(project.id, { webhookId: w.id, since, until }).id).envelope.data;
    expect(data('2026-09-28', '2026-10-01')).toMatchObject({
      since: '2026-09-28T00:00:00.000Z',
      until: '2026-10-02T00:00:00.000Z',
      counts: { closed: 1, opened: 2 },
    });
    // An instant `until` is exclusive: "Ship login" closed at 2026-10-02T09:00 falls into the next window.
    expect(data('2026-10-01T00:00:00Z', '2026-10-02T09:00:00Z')).toMatchObject({
      until: '2026-10-02T09:00:00.000Z',
      counts: { closed: 0, opened: 1 },
    });
    expect(data('2026-10-02T09:00:00Z', '2026-10-02T09:00:01Z')).toMatchObject({ counts: { closed: 1, opened: 0 } });
    expect(() => svc.digest.sendNow(project.id, { webhookId: w.id, since: '2026-10-03', until: '2026-10-01' })).toThrow(
      InvalidInputError,
    );
  });

  it('an empty digest stays whole in the envelope (capSize keeps data)', () => {
    const { project } = setup();
    const w = hook(project.id);
    const d = svc.digest.build(project.id);
    const env = svc.webhooks.getDelivery(svc.digest.sendNow(project.id, { webhookId: w.id }).id).envelope;
    expect(env.data).toEqual(digestDeliveryData({ ...d, generatedAt: env.occurredAt }));
    expect(env.data).not.toHaveProperty('truncated');
    expect(String(env.data.markdown)).toContain('_Nothing to report for this period._');
    expect(digestEnvelope(project, null, d.generatedAt, digestDeliveryData(d)).data).toEqual(digestDeliveryData(d));
  });

  it('a scheduled run changes only the run bookkeeping, so the open settings form keeps its unsaved edits', () => {
    const { project } = setup();
    const w = hook(project.id);
    const before = svc.digest.setSettings(project.id, {
      cron: '0 9 * * *',
      timezone: 'Europe/Warsaw',
      webhookId: w.id,
    });
    expect(svc.digest.runDue(new Date('2026-10-06T07:30:00Z')).sent).toHaveLength(1);
    const after = svc.digest.getSettings(project.id)!;
    expect(after.lastRunAt).not.toBe(before.lastRunAt);
    expect(after.nextRunAt).not.toBe(before.nextRunAt);
    // The web form's key (lib/digest digestFormKey) is built from exactly these: they must not move.
    const { lastRunAt: _a, nextRunAt: _b, updatedAt: _c, ...config } = after;
    const { lastRunAt: _d, nextRunAt: _e, updatedAt: _f, ...configBefore } = before;
    expect(config).toEqual(configBefore);
  });

  it('sendNow: 409 without a webhook or with a disabled one, 400 for a foreign webhook', () => {
    const { project } = setup();
    expect(() => svc.digest.sendNow(project.id, {})).toThrow(ConflictError);
    const w = hook(project.id);
    svc.webhooks.update(w.id, { enabled: false });
    expect(() => svc.digest.sendNow(project.id, { webhookId: w.id })).toThrow(ConflictError);
    const other = svc.agents.register({ name: 'x', project: 'other' }).project;
    expect(() => svc.digest.sendNow(project.id, { webhookId: hook(other.id).id })).toThrow(InvalidInputError);
  });

  it('runDue sends nothing before the time, then one digest covering lastRunAt..due run, and advances nextRunAt', () => {
    const { project } = seedWeek();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id }); // daily 09:00 UTC, window starts 2026-10-05T08:00
    expect(svc.digest.runDue(new Date('2026-10-05T08:59:00Z'))).toEqual({
      sent: [],
      mailed: [],
      skipped: [],
      failed: [],
    });

    at('2026-10-05T09:00:20Z');
    svc.tasks.create({ projectId: project.id, title: 'Fresh' });
    events.length = 0;
    const r = svc.digest.runDue(new Date('2026-10-05T09:00:30Z'));
    expect(r.failed).toEqual([]);
    expect(r.sent).toHaveLength(1);
    const delivery = svc.webhooks.getDelivery(r.sent[0]!.deliveryId);
    expect(delivery.envelope.data).toMatchObject({
      since: '2026-10-05T08:00:00.000Z',
      until: '2026-10-05T09:00:00.000Z',
    });
    expect(svc.digest.getSettings(project.id)).toMatchObject({
      lastRunAt: '2026-10-05T09:00:00.000Z',
      nextRunAt: '2026-10-06T09:00:00.000Z',
    });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['project.changed', 'webhook.changed']));
    // The same instant again: nothing is due.
    expect(svc.digest.runDue(new Date('2026-10-05T09:00:40Z')).sent).toEqual([]);
    expect(sqlRows("SELECT id FROM webhook_deliveries WHERE event = 'project.digest'")).toHaveLength(1);
  });

  it('after downtime sends one catch-up digest dated by the latest missed run', () => {
    const { project } = setup();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    const r = svc.digest.runDue(new Date('2026-10-08T12:00:00Z'));
    expect(r.sent).toHaveLength(1);
    expect(svc.webhooks.getDelivery(r.sent[0]!.deliveryId).envelope.data).toMatchObject({
      since: '2026-10-05T08:00:00.000Z',
      until: '2026-10-08T09:00:00.000Z',
    });
    expect(svc.digest.getSettings(project.id)!.nextRunAt).toBe('2026-10-09T09:00:00.000Z');
  });

  it('skips a disabled webhook but still advances the schedule', () => {
    const { project } = setup();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    svc.webhooks.update(w.id, { enabled: false });
    const r = svc.digest.runDue(new Date('2026-10-05T09:30:00Z'));
    expect(r).toEqual({
      sent: [],
      mailed: [],
      skipped: [{ projectId: project.id, reason: 'webhook disabled' }],
      failed: [],
    });
    expect(svc.digest.getSettings(project.id)!.nextRunAt).toBe('2026-10-06T09:00:00.000Z');
    expect(sqlRows("SELECT id FROM webhook_deliveries WHERE event = 'project.digest'")).toEqual([]);
  });

  it('a failing project is reported, rolled back (retried next tick) and does not stop the others', () => {
    const a = setup().project;
    const b = svc.agents.register({ name: 'y', project: 'second' }).project;
    const wa = hook(a.id);
    const wb = hook(b.id);
    svc.digest.setSettings(a.id, { cron: '0 9 * * *', webhookId: wa.id });
    svc.digest.setSettings(b.id, { cron: '0 9 * * *', webhookId: wb.id });
    sqlite.exec(
      `CREATE TRIGGER boom BEFORE INSERT ON webhook_deliveries WHEN NEW.webhook_id = '${wa.id}' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    const r = svc.digest.runDue(new Date('2026-10-05T09:30:00Z'));
    expect(r.sent.map((s) => s.projectId)).toEqual([b.id]);
    expect(r.failed.map((f) => f.projectId)).toEqual([a.id]);
    expect(svc.digest.getSettings(a.id)!.nextRunAt).toBe('2026-10-05T09:00:00.000Z'); // unchanged
    sqlite.exec('DROP TRIGGER boom');
    expect(svc.digest.runDue(new Date('2026-10-05T09:31:00Z')).sent.map((s) => s.projectId)).toEqual([a.id]);
  });

  describe('failure backoff and auto-disable', () => {
    const boom = (projectId: string, webhookId: string) => {
      sqlite.exec(
        `CREATE TRIGGER boom BEFORE INSERT ON webhook_deliveries WHEN NEW.webhook_id = '${webhookId}' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
      );
      return projectId;
    };

    it('records the failure, waits 1 min, doubles, and a success resets the streak', () => {
      const { project } = setup();
      const w = hook(project.id);
      svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
      boom(project.id, w.id);
      const r1 = svc.digest.runDue(new Date('2026-10-05T09:00:30Z'));
      expect(r1.failed).toMatchObject([{ projectId: project.id, failures: 1, disabled: false }]);
      expect(svc.digest.getSettings(project.id)).toMatchObject({
        consecutiveFailures: 1,
        lastError: expect.stringContaining('boom'),
        lastFailedAt: '2026-10-05T09:00:30.000Z',
      });
      // within the 1 min backoff: not attempted
      expect(svc.digest.runDue(new Date('2026-10-05T09:01:00Z'))).toEqual({
        sent: [],
        mailed: [],
        skipped: [],
        failed: [],
      });
      // after it: attempted again, 2nd failure waits 2 min
      expect(svc.digest.runDue(new Date('2026-10-05T09:01:30Z')).failed).toMatchObject([{ failures: 2 }]);
      expect(svc.digest.runDue(new Date('2026-10-05T09:03:00Z')).failed).toEqual([]);
      sqlite.exec('DROP TRIGGER boom');
      expect(svc.digest.runDue(new Date('2026-10-05T09:03:30Z')).sent).toHaveLength(1);
      expect(svc.digest.getSettings(project.id)).toMatchObject({
        consecutiveFailures: 0,
        lastError: null,
        lastFailedAt: null,
      });
    });

    it('switches the digest off at the 10th failure in a row (activity digest.disabled) and saving re-enables it', () => {
      const { project } = setup();
      const w = hook(project.id);
      svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
      boom(project.id, w.id);
      let t = Date.parse('2026-10-05T09:00:30Z');
      let last: ReturnType<typeof svc.digest.runDue> | undefined;
      for (let i = 0; i < 10; i++) {
        last = svc.digest.runDue(new Date(t));
        t += 2 * 3_600_000; // beyond any backoff
      }
      expect(last!.failed).toMatchObject([{ failures: 10, disabled: true }]);
      expect(svc.digest.getSettings(project.id)).toMatchObject({ nextRunAt: null, consecutiveFailures: 10 });
      expect(
        sqlRows<{ payload: string }>("SELECT payload FROM activity WHERE type = 'digest.disabled'").map((r) =>
          JSON.parse(r.payload),
        ),
      ).toMatchObject([{ failures: 10, error: expect.stringContaining('boom') }]);
      expect(svc.digest.runDue(new Date(t))).toEqual({ sent: [], mailed: [], skipped: [], failed: [] });
      sqlite.exec('DROP TRIGGER boom');
      // an identical PUT re-enables
      const re = svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
      expect(re).toMatchObject({ consecutiveFailures: 0, lastError: null });
      expect(re.nextRunAt).not.toBeNull();
    });
  });
});

describe('digest by email', () => {
  /** Fresh services with SMTP "configured" (the mail channel and the digest mails on). */
  const mailOn = () => {
    sqlite.close();
    const o = openDb(':memory:');
    sqlite = o.sqlite;
    svc = createServices(o.db, new EventBus(), {
      digest: { clock: () => clockNow },
      webhooks: { publicUrl: 'http://awm.test' },
      mail: { enabled: true },
    });
  };
  /** Ola: opted in with an address; Bo: opted in without one; Cy: an address, not opted in. */
  const people = () => {
    const ola = svc.users.create({ name: 'Ola', role: 'member', email: 'ola@example.com' }).user;
    const bo = svc.users.create({ name: 'Bo', role: 'member' }).user;
    const cy = svc.users.create({ name: 'Cy', role: 'member', email: 'cy@example.com' }).user;
    for (const u of [ola, bo]) svc.notifications.setGlobal(u.id, { kinds: { projectDigest: { channels: ['email'] } } });
    return { ola, bo, cy };
  };
  const digestMails = () =>
    sqlRows<{ id: string; userId: string; toEmail: string; projectId: string; payload: string; status: string }>(
      "SELECT id, user_id AS userId, to_email AS toEmail, project_id AS projectId, payload, status FROM mail_deliveries WHERE kind = 'digest' ORDER BY rowid",
    );

  it('runDue mails the same report to the opted-in users with an address only, next to the webhook delivery', () => {
    mailOn();
    const { project } = setup();
    const { ola } = people();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    const r = svc.digest.runDue(new Date('2026-10-05T09:30:00Z'));
    expect(r.failed).toEqual([]);
    expect(r.sent).toHaveLength(1);
    const mails = digestMails();
    expect(mails.map((m) => [m.userId, m.toEmail, m.projectId, m.status])).toEqual([
      [ola.id, 'ola@example.com', project.id, 'pending'],
    ]);
    expect(r.mailed).toEqual([{ projectId: project.id, deliveryIds: [mails[0]!.id] }]);
    const digest = ProjectDigestSchema.parse(JSON.parse(mails[0]!.payload));
    expect(digest).toMatchObject({
      project: { id: project.id, name: 'demo' },
      since: '2026-10-05T08:00:00.000Z',
      until: '2026-10-05T09:00:00.000Z',
    });
    expect(svc.webhooks.getDelivery(r.sent[0]!.deliveryId).envelope.data).toMatchObject({
      since: digest.since,
      until: digest.until,
    });
  });

  it('a disabled webhook with mail recipients is not skipped: mails only, the schedule advances', () => {
    mailOn();
    const { project } = setup();
    people();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    svc.webhooks.update(w.id, { enabled: false });
    const r = svc.digest.runDue(new Date('2026-10-05T09:30:00Z'));
    expect(r).toMatchObject({ sent: [], skipped: [], failed: [] });
    expect(r.mailed).toHaveLength(1);
    expect(digestMails()).toHaveLength(1);
    expect(sqlRows("SELECT id FROM webhook_deliveries WHERE event = 'project.digest'")).toEqual([]);
    expect(svc.digest.getSettings(project.id)!.nextRunAt).toBe('2026-10-06T09:00:00.000Z');
  });

  it('a project override mutes the digest mail; without any opted-in address a disabled webhook is skipped', () => {
    mailOn();
    const { project } = setup();
    const { ola } = people();
    svc.notifications.setProjectOverride(ola.id, project.id, { kinds: {}, muted: true });
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    svc.webhooks.update(w.id, { enabled: false });
    const r = svc.digest.runDue(new Date('2026-10-05T09:30:00Z'));
    expect(r).toEqual({
      sent: [],
      mailed: [],
      skipped: [{ projectId: project.id, reason: 'webhook disabled' }],
      failed: [],
    });
    expect(digestMails()).toEqual([]);
  });

  it('settings list the recipients: the webhook first, then the opted-in users with an address', () => {
    mailOn();
    const { project } = setup();
    const { ola } = people();
    const w = hook(project.id);
    const s = svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    // Bo opted in but has no address (the mailer skips him); Cy has an address but did not opt in.
    expect(s.recipients).toEqual([
      { kind: 'webhook', id: w.id, name: 'digest-hook' },
      { kind: 'user', id: ola.id, name: 'Ola' },
    ]);
    expect(svc.digest.getSettings(project.id)!.recipients).toEqual(s.recipients);
  });

  it('settings list only the webhook while SMTP is off', () => {
    const { project } = setup();
    people();
    const w = hook(project.id);
    const s = svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    expect(s.recipients).toEqual([{ kind: 'webhook', id: w.id, name: 'digest-hook' }]);
  });

  it('mail off (no SMTP): opted-in users get no rows', () => {
    const { project } = setup();
    people();
    const w = hook(project.id);
    svc.digest.setSettings(project.id, { cron: '0 9 * * *', webhookId: w.id });
    expect(svc.digest.runDue(new Date('2026-10-05T09:30:00Z'))).toMatchObject({ mailed: [] });
    svc.digest.sendNow(project.id, { webhookId: w.id });
    expect(digestMails()).toEqual([]);
  });

  it('sendNow mails the opted-in users unless email: false; the webhook part is unchanged', () => {
    mailOn();
    const { project } = setup();
    const { ola } = people();
    const w = hook(project.id);
    const d = svc.digest.sendNow(project.id, { webhookId: w.id, since: '2026-09-29', until: '2026-10-04' });
    expect(d).toMatchObject({ event: 'project.digest', status: 'pending' });
    const mails = digestMails();
    expect(mails.map((m) => m.userId)).toEqual([ola.id]);
    expect(JSON.parse(mails[0]!.payload)).toMatchObject({
      since: '2026-09-29T00:00:00.000Z',
      until: '2026-10-05T00:00:00.000Z',
    });
    svc.digest.sendNow(project.id, { webhookId: w.id, email: false });
    expect(digestMails()).toHaveLength(1);
    // A disabled webhook still fails the whole "Send now" (409), mails included.
    svc.webhooks.update(w.id, { enabled: false });
    expect(() => svc.digest.sendNow(project.id, { webhookId: w.id })).toThrow(ConflictError);
    expect(digestMails()).toHaveLength(1);
  });
});
