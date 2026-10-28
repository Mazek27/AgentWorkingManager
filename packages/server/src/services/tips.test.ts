import { BOARD_EVENT_PROJECT_ID, type ServerEvent, TipsReportSchema } from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../db/index.js';
import { activity } from '../db/schema.js';
import { InvalidInputError } from '../errors.js';
import { EventBus } from '../events.js';
import { newId } from '../util.js';
import { createServices, type Services } from './index.js';
import { normalizeFriction, TIPS_SECTION_MAX } from './tips.js';
import { renderTipsMarkdown } from './tips-markdown.js';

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

const HOUR = 3_600_000;
/** Generate "now": a little after the rows written at the real time. */
const later = () => new Date(Date.now() + 1000);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const setup = (project = 'demo') => {
  const { agent, project: p } = svc.agents.register({ name: `alice-${project}`, project });
  const t = (title: string) => svc.tasks.create({ projectId: p.id, title });
  return { agent, project: p, t };
};

const handoff = (projectId: string, taskId: string, friction: string[], createdAt?: string) =>
  svc.activity.record({
    projectId,
    taskId,
    type: 'task.handoff',
    payload: { changed: 'x', files: [], remaining: '', retro: { friction } },
    ...(createdAt ? { createdAt } : {}),
  });

const window = () => ({ start: ago(24 * HOUR), end: later().toISOString() });

describe('tips service', () => {
  it('groups normalised friction, most frequent first, with the tasks', () => {
    const { project, t } = setup();
    const [a, b, c] = [t('A'), t('B'), t('C')];
    handoff(project.id, a.id, ['Flaky  tests.', 'unclear brief']);
    handoff(project.id, b.id, ['flaky tests', 'FLAKY TESTS']);
    handoff(project.id, c.id, ['Flaky tests', 'slow CI']);
    handoff(project.id, c.id, ['unclear brief']);
    handoff(project.id, a.id, ['old friction'], ago(48 * HOUR)); // outside the window
    const w = window();
    const data = svc.tips.collect(project.id, w.start, w.end);
    const friction = data.sections.find((s) => s.id === 'friction');
    expect(friction?.items.map((i) => [i.label, i.count])).toEqual([
      ['Flaky tests.', 3],
      ['unclear brief', 2],
      ['slow CI', 1],
    ]);
    expect(friction?.items[0]?.taskIds).toEqual([a.id, b.id, c.id]);
    expect(friction?.items[0]?.projectId).toBeUndefined();
    expect(data.totals.retros).toBe(4);
    expect(normalizeFriction('  Flaky   TESTS!. ')).toBe('flaky tests');
  });

  it('ranks failing checks per kind and flaky tests by retries in the window', () => {
    const { project, t } = setup();
    const [a, b] = [t('A'), t('B')];
    const fail = { file: 'src/a.test.ts', name: 'a > breaks' };
    svc.checks.report(a.id, { kind: 'test', status: 'failed', command: 'vitest', failures: [fail] });
    svc.checks.report(b.id, { kind: 'test', status: 'failed', command: 'vitest', failures: [fail] });
    svc.checks.report(b.id, { kind: 'test', status: 'passed', command: 'vitest' });
    svc.checks.report(a.id, { kind: 'lint', status: 'failed', command: 'biome' });
    const flakyA = { file: 'src/f.test.ts', name: 'timing' };
    const flakyB = { file: 'src/g.test.ts', name: 'race' };
    svc.checks.report(a.id, { kind: 'test', status: 'passed', command: 'vitest', retriedPass: [flakyA, flakyB] });
    svc.checks.report(b.id, { kind: 'test', status: 'passed', command: 'vitest', retriedPass: [flakyA, flakyA] });
    const w = window();
    const data = svc.tips.collect(project.id, w.start, w.end);
    expect(data.totals).toMatchObject({ checks: 6, checkFailures: 3, flakyTests: 2 });
    const checks = data.sections.find((s) => s.id === 'checks');
    expect(checks?.items.map((i) => [i.label, i.count])).toEqual([
      ['test runs failed', 2],
      ['lint runs failed', 1],
    ]);
    expect(checks?.items[0]?.detail).toBe('2 of 5 runs failed; most failing: src/a.test.ts > a > breaks (2)');
    expect(checks?.items[0]?.taskIds).toEqual([a.id, b.id]);
    const flaky = data.sections.find((s) => s.id === 'flaky');
    expect(flaky?.items.map((i) => [i.label, i.count, i.detail])).toEqual([
      ['src/f.test.ts > timing', 2, '2 retried passes in total'],
      ['src/g.test.ts > race', 1, '1 retried pass in total'],
    ]);
  });

  it('ranks budget, overlaps, path conflicts and auto-resume warnings and omits empty sections', () => {
    const { project, t } = setup();
    const [a, b, c, d] = [t('A'), t('B'), t('C'), t('D')];
    const rec = (
      taskId: string,
      type: 'task.budget_warned' | 'task.overlap_warned' | 'task.auto_resumed' | 'task.auto_resume_gave_up',
      payload: Record<string, unknown>,
    ) => svc.activity.record({ projectId: project.id, taskId, type, payload });
    rec(a.id, 'task.budget_warned', { pct: 85, spentUsd: 8.5, budgetUsd: 10, threshold: 80 });
    rec(b.id, 'task.budget_warned', { pct: 80, spentUsd: 4, budgetUsd: 5, threshold: 80 });
    rec(b.id, 'task.budget_warned', { pct: 130, spentUsd: 6.5, budgetUsd: 5, threshold: 100 });
    // Two warnings on the pair (a, b) (one row per side each), one on (c, d).
    for (const files of [['x.ts'], ['y.ts']]) {
      rec(a.id, 'task.overlap_warned', { taskId: a.id, otherTaskId: b.id, files });
      rec(b.id, 'task.overlap_warned', { taskId: b.id, otherTaskId: a.id, files });
    }
    rec(c.id, 'task.overlap_warned', { taskId: c.id, otherTaskId: d.id, files: ['z.ts'] });
    rec(d.id, 'task.overlap_warned', { taskId: d.id, otherTaskId: c.id, files: ['z.ts'] });
    rec(c.id, 'task.auto_resumed', { attempt: 1, maxAttempts: 2 });
    rec(c.id, 'task.auto_resumed', { attempt: 2, maxAttempts: 2 });
    rec(d.id, 'task.auto_resumed', { attempt: 1, maxAttempts: 1 });
    rec(d.id, 'task.auto_resume_gave_up', { attempts: 1, maxAttempts: 1 });
    // Not an ActivityType of this server: matched by name.
    opened.db
      .insert(activity)
      .values({
        id: newId(),
        projectId: project.id,
        taskId: a.id,
        type: 'task.path_conflict' as never,
        payload: { otherTaskId: c.id, files: ['shared.ts'] },
        createdAt: new Date().toISOString(),
      })
      .run();
    const w = window();
    const data = svc.tips.collect(project.id, w.start, w.end);
    expect(data.sections.map((s) => s.id)).toEqual(['budget', 'overlaps', 'path_conflicts', 'auto_resume']);
    const [budget, overlaps, conflicts, resume] = data.sections;
    expect(budget?.items.map((i) => [i.taskIds, i.count, i.detail])).toEqual([
      [[b.id], 2, '130% of $5.00 used ($6.50 spent)'],
      [[a.id], 1, '85% of $10.00 used ($8.50 spent)'],
    ]);
    expect(budget?.items[0]?.label).toBe(`${svc.tasks.mustGet(b.id).key} B`);
    expect(overlaps?.items.map((i) => [i.count, i.detail, [...(i.taskIds ?? [])].sort()])).toEqual([
      [2, 'x.ts, y.ts', [a.id, b.id].sort()],
      [1, 'z.ts', [c.id, d.id].sort()],
    ]);
    expect(conflicts?.items).toMatchObject([{ count: 1, detail: 'shared.ts', taskIds: [a.id, c.id] }]);
    expect(resume?.items.map((i) => [i.taskIds, i.count, i.detail])).toEqual([
      [[d.id], 2, 'gave up: the task stays orphaned'],
      [[c.id], 2, 'resumed by a worker'],
    ]);
    // 3 budget + 3 overlaps + 1 conflict + 4 auto-resume.
    expect(data.totals.warnings).toBe(11);
  });

  it('caps each section at TIPS_SECTION_MAX items', () => {
    const { project, t } = setup();
    const task = t('A');
    handoff(
      project.id,
      task.id,
      Array.from({ length: TIPS_SECTION_MAX + 3 }, (_, i) => `point ${i}`),
    );
    const w = window();
    expect(svc.tips.collect(project.id, w.start, w.end).sections[0]?.items).toHaveLength(TIPS_SECTION_MAX);
  });

  it('scopes a project report to its project; the global report spans all and names the item project', () => {
    const one = setup('one');
    const two = setup('two');
    const a = one.t('A');
    const b = two.t('B');
    handoff(one.project.id, a.id, ['slow ci']);
    handoff(two.project.id, b.id, ['slow CI']);
    handoff(two.project.id, b.id, ['only two']);
    const w = window();
    const p1 = svc.tips.collect(one.project.id, w.start, w.end);
    expect(p1.sections[0]?.items.map((i) => [i.label, i.count])).toEqual([['slow ci', 1]]);
    const all = svc.tips.collect(null, w.start, w.end);
    expect(all.sections[0]?.items.map((i) => [i.label, i.count, i.projectId])).toEqual([
      ['slow ci', 2, undefined],
      ['only two', 1, two.project.id],
    ]);
    expect(svc.tips.hasActivity(one.project.id, w.start, w.end)).toBe(true);
    expect(svc.tips.hasActivity(one.project.id, ago(100 * HOUR), ago(90 * HOUR))).toBe(false);
    expect(svc.tips.activeProjectIds(w.start, w.end).sort()).toEqual([one.project.id, two.project.id].sort());
  });

  it('generate stores one row per project and day, a rerun replaces it, and emits tips.changed', () => {
    const { project, t } = setup();
    const a = t('A');
    handoff(project.id, a.id, ['first']);
    events.length = 0;
    const first = svc.tips.generate(project.id, '2026-10-28', later());
    expect(TipsReportSchema.parse(first)).toEqual(first);
    expect(first.markdown).toContain('# Tips for 2026-10-28: demo');
    expect(first.markdown).toContain('- **first** (1 handoff)');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tips.changed', projectId: project.id, day: '2026-10-28' }),
    );

    handoff(project.id, a.id, ['second']);
    events.length = 0;
    const rerun = svc.tips.generate(project.id, '2026-10-28', later());
    expect(rerun.id).toBe(first.id);
    expect(rerun.createdAt).toBe(first.createdAt);
    expect(rerun.updatedAt > first.updatedAt).toBe(true);
    expect(rerun.markdown).toContain('second');
    expect(svc.tips.list(project.id)).toHaveLength(1);
    expect(events.filter((e) => e.type === 'tips.changed')).toHaveLength(1);

    const global = svc.tips.generate(null, '2026-10-28', later());
    expect(global.projectId).toBeNull();
    expect(global.id).not.toBe(first.id);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tips.changed', projectId: BOARD_EVENT_PROJECT_ID }));
    expect(svc.tips.generate(null, '2026-10-28', later()).id).toBe(global.id);
    expect(svc.tips.list(null)).toHaveLength(1);
  });

  it('lists newest day first with a days cap, and latest returns the newest', () => {
    const { project } = setup();
    expect(svc.tips.latest(project.id)).toBeNull();
    for (const day of ['2026-10-26', '2026-10-28', '2026-10-27']) svc.tips.generate(project.id, day, later());
    expect(svc.tips.list(project.id).map((r) => r.day)).toEqual(['2026-10-28', '2026-10-27', '2026-10-26']);
    expect(svc.tips.list(project.id, { days: 2 }).map((r) => r.day)).toEqual(['2026-10-28', '2026-10-27']);
    expect(svc.tips.latest(project.id)?.day).toBe('2026-10-28');
    expect(svc.tips.latest(null)).toBeNull();
    expect(() => svc.tips.generate(project.id, '28.10.2026')).toThrow(InvalidInputError);
  });

  it('renders an empty report with totals and a plain note', () => {
    const md = renderTipsMarkdown(
      {
        windowStart: '2026-10-27T10:00:00.000Z',
        windowEnd: '2026-10-28T10:00:00.000Z',
        totals: { checks: 1, checkFailures: 0, flakyTests: 0, retros: 0, warnings: 0 },
        sections: [],
      },
      { title: 'Tips *x*' },
    );
    expect(md).toBe(
      [
        '# Tips \\*x\\*',
        '_2026-10-27 10:00 to 2026-10-28 10:00 UTC_',
        '',
        '**Totals:** 1 check · 0 failed · 0 flaky tests · 0 retros · 0 warnings',
        '',
        'Nothing to improve in this window.',
      ].join('\n'),
    );
  });
});
