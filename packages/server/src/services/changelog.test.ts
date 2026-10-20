import {
  EXPORT_SUMMARY_MAX_CHARS,
  type ProjectChangelog,
  ProjectChangelogSchema,
  resolveChangelogRange,
  type ServerEvent,
} from '@awm/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../db/index.js';
import { NotFoundError } from '../errors.js';
import { EventBus } from '../events.js';
import { noteSummary, pickSummary } from './changelog.js';
import { renderChangelogMarkdown } from './changelog-markdown.js';
import { createServices, type Services } from './index.js';

let svc: Services;
let events: ServerEvent[];
let sqlite: ReturnType<typeof openDb>['sqlite'];

beforeEach(() => {
  const opened = openDb(':memory:');
  sqlite = opened.sqlite;
  const bus = new EventBus();
  events = [];
  bus.subscribe((e) => events.push(e));
  svc = createServices(opened.db, bus);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
  sqlite.close();
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));
const setup = () => svc.agents.register({ name: 'alice', project: 'demo' });

describe('pickSummary', () => {
  it('returns the last timestamped note without its prefix', () => {
    expect(pickSummary('[2026-01-01T00:00:00Z] first\n\n[2026-01-02T00:00:00Z] final summary\nline 2')).toBe(
      'final summary\nline 2',
    );
  });

  it('falls back to the whole untimestamped notes', () => {
    expect(pickSummary('  Replaced notes\n\nsecond paragraph  ')).toBe('Replaced notes\n\nsecond paragraph');
  });

  it('uses the last timestamped paragraph after replaced notes', () => {
    expect(pickSummary('Replaced\n\n[2026-01-02T00:00:00Z] appended')).toBe('appended');
  });

  it('is null for empty notes', () => {
    expect(pickSummary(null)).toBeNull();
    expect(pickSummary('   ')).toBeNull();
    expect(pickSummary('[2026-01-02T00:00:00Z] ')).toBeNull();
  });

  it('truncates at the cap', () => {
    const s = pickSummary('x'.repeat(EXPORT_SUMMARY_MAX_CHARS + 50))!;
    expect(s).toHaveLength(EXPORT_SUMMARY_MAX_CHARS);
    expect(s.endsWith('…')).toBe(true);
  });
});

describe('noteSummary', () => {
  it('uses the newest entry body, else pickSummary of the legacy notes', () => {
    expect(noteSummary('  entry body ', '[2026-01-01T00:00:00Z] old')).toBe('entry body');
    expect(noteSummary(undefined, '[2026-01-01T00:00:00Z] old')).toBe('old');
    expect(noteSummary('   ', null)).toBeNull();
  });
});

describe('resolveChangelogRange', () => {
  it('date-only bounds are inclusive UTC days; datetimes are normalised', () => {
    expect(resolveChangelogRange('2026-01-01', '2026-01-31')).toEqual({
      since: '2026-01-01T00:00:00.000Z',
      until: '2026-01-31T23:59:59.999Z',
    });
    expect(resolveChangelogRange('2026-01-01T12:00:00+02:00')).toEqual({
      since: '2026-01-01T10:00:00.000Z',
      until: null,
    });
    expect(resolveChangelogRange()).toEqual({ since: null, until: null });
  });
});

describe('changelog service', () => {
  it('lists only done tasks, newest completion first, with agent and handoff summary', () => {
    const { agent, project } = setup();
    const a = svc.tasks.create({ projectId: project.id, title: 'A', dueDate: '2026-03-05' });
    const b = svc.tasks.create({ projectId: project.id, title: 'B' });
    svc.tasks.create({ projectId: project.id, title: 'open' });
    at('2026-03-02T09:00:00Z');
    svc.tasks.update(
      a.id,
      { status: 'done', summary: { changed: 'Did A', files: ['a.ts'], remaining: 'docs' } },
      { agentId: agent.id },
    );
    at('2026-03-03T09:00:00Z');
    svc.tasks.update(b.id, { status: 'done' });
    const c = svc.changelog.build(project.id);
    ProjectChangelogSchema.parse(c);
    expect(c.total).toBe(2);
    expect(c.entries.map((e) => e.title)).toEqual(['B', 'A']);
    expect(c.entries[1]).toMatchObject({
      completedAt: '2026-03-02T09:00:00.000Z',
      completedBy: 'alice',
      summary: 'Did A',
      summarySource: 'handoff',
      remaining: 'docs',
      files: ['a.ts'],
      dueDate: '2026-03-05',
    });
    expect(c.entries[0]!.dueDate).toBeNull();
    // Completed from the UI: no agent, no summary.
    expect(c.entries[0]).toMatchObject({ completedBy: null, summary: null, summarySource: null });
    expect(c.entries[0]).not.toHaveProperty('subtasks');
  });

  it('falls back to the last note when there is no handoff', () => {
    const { agent, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.addNote(t.id, { text: 'progress' }, { agentId: agent.id });
    svc.tasks.addNote(t.id, { text: 'Final: shipped it' }, { agentId: agent.id });
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({
      summary: 'Final: shipped it',
      summarySource: 'notes',
    });
  });

  it('prefers the newest task-level note entry over subtask entries and the notes text', () => {
    const { agent, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['s'] });
    svc.tasks.update(t.id, { notes: '[2026-01-01T00:00:00Z] legacy paragraph' });
    svc.tasks.addNote(t.id, { text: 'Final: entry' }, { agentId: agent.id });
    at('2026-03-01T11:00:00Z');
    svc.tasks.addNote(t.id, { text: 'subtask detail', subtaskId: t.subtasks[0]!.id }, { agentId: agent.id });
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({
      summary: 'Final: entry',
      summarySource: 'notes',
    });
  });

  it('falls back to the notes text of boards from before note entries', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { notes: '[2026-01-01T00:00:00Z] old\n\n[2026-01-02T00:00:00Z] legacy final' });
    svc.tasks.update(t.id, { status: 'done' });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({
      summary: 'legacy final',
      summarySource: 'notes',
    });
  });

  it('uses the latest done transition after a reopen', () => {
    const { agent, project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.update(t.id, { status: 'done' });
    at('2026-03-05T00:00:00Z');
    svc.tasks.update(t.id, { status: 'todo' });
    expect(svc.changelog.build(project.id).total).toBe(0);
    at('2026-03-06T00:00:00Z');
    svc.tasks.update(t.id, { status: 'done' }, { agentId: agent.id });
    const c = svc.changelog.build(project.id);
    expect(c.entries).toHaveLength(1);
    expect(c.entries[0]).toMatchObject({ completedAt: '2026-03-06T00:00:00.000Z', completedBy: 'alice' });
  });

  it('review gate: completedBy is the agent who submitted for review, completedAt the approval; without the gate unchanged', () => {
    const { agent, project } = setup();
    svc.projects.update(project.id, { reviewRequired: true });
    const t = svc.tasks.create({ projectId: project.id, title: 'T' });
    svc.tasks.claim(t.id, agent.id);
    at('2026-03-02T00:00:00Z');
    svc.tasks.update(
      t.id,
      { status: 'in_review', summary: { changed: 'Did T', files: [], remaining: '' } },
      { agentId: agent.id },
    );
    at('2026-03-03T00:00:00Z');
    svc.tasks.update(t.id, { status: 'done' });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({
      completedAt: '2026-03-03T00:00:00.000Z',
      completedBy: 'alice',
    });
    const plain = svc.agents.register({ name: 'bob', project: 'plain' });
    const u = svc.tasks.create({ projectId: plain.project.id, title: 'U' });
    svc.tasks.update(u.id, { status: 'done' });
    expect(svc.changelog.build(plain.project.id).entries[0]).toMatchObject({ completedBy: null });
  });

  it('created-as-done counts with its creation row; without a status row it falls back to createdAt', () => {
    const { agent, project } = setup();
    at('2026-03-02T00:00:00Z');
    const viaAgent = svc.tasks.create({ projectId: project.id, title: 'agent', status: 'done' }, { agentId: agent.id });
    at('2026-03-03T00:00:00Z');
    const legacy = svc.tasks.create({ projectId: project.id, title: 'legacy', status: 'done' }, { agentId: agent.id });
    // Legacy data: no activity rows for the task at all.
    sqlite.prepare('delete from activity where task_id = ?').run(legacy.id);
    const byId = new Map(svc.changelog.build(project.id).entries.map((e) => [e.taskId, e]));
    expect(byId.get(viaAgent.id)).toMatchObject({ completedAt: '2026-03-02T00:00:00.000Z', completedBy: 'alice' });
    expect(byId.get(legacy.id)).toMatchObject({ completedAt: legacy.createdAt, completedBy: null });
  });

  it('filters by since / until (inclusive UTC days)', () => {
    const { project } = setup();
    for (const [title, day] of [
      ['d1', '2026-03-01T23:59:00Z'],
      ['d2', '2026-03-02T00:00:00Z'],
      ['d3', '2026-03-03T23:59:59Z'],
      ['d4', '2026-03-04T00:00:00Z'],
    ] as const) {
      at(day);
      svc.tasks.create({ projectId: project.id, title, status: 'done' });
    }
    const titles = (since?: string, until?: string) =>
      svc.changelog.build(project.id, { since, until }).entries.map((e) => e.title);
    expect(titles('2026-03-02', '2026-03-03')).toEqual(['d3', 'd2']);
    expect(titles('2026-03-03')).toEqual(['d4', 'd3']);
    expect(titles(undefined, '2026-03-01')).toEqual(['d1']);
    expect(titles('2026-03-02T00:00:00.001Z', '2026-03-03T23:59:59Z')).toEqual(['d3']);
  });

  it('with a window reads only the history of tasks with activity (or created) in it', () => {
    const { agent, project } = setup();
    at('2026-02-01T00:00:00Z');
    const old = svc.tasks.create({ projectId: project.id, title: 'old' }, { agentId: agent.id });
    svc.tasks.addNote(old.id, { text: 'old summary' }, { agentId: agent.id });
    svc.tasks.update(old.id, { status: 'done' }, { agentId: agent.id });
    // Created long before the window, finished inside it after a reopen: its whole history still counts.
    const reopened = svc.tasks.create(
      { projectId: project.id, title: 'reopened', subtasks: ['s'] },
      { agentId: agent.id },
    );
    svc.tasks.update(reopened.id, { status: 'done' }, { agentId: agent.id });
    at('2026-03-04T00:00:00Z');
    svc.tasks.update(reopened.id, { status: 'todo' });
    at('2026-03-05T00:00:00Z');
    svc.subtasks.update(svc.tasks.get(reopened.id)!.subtasks[0]!.id, { status: 'done' }, { agentId: agent.id });
    svc.tasks.update(reopened.id, { status: 'done' }, { agentId: agent.id });
    // Finished inside the window, reopened and finished again after it: not in the window.
    const later = svc.tasks.create({ projectId: project.id, title: 'later' });
    svc.tasks.update(later.id, { status: 'done' });
    at('2026-03-10T00:00:00Z');
    svc.tasks.update(later.id, { status: 'todo' });
    svc.tasks.update(later.id, { status: 'done' });
    // Legacy task without activity, created in the window: completedAt falls back to createdAt.
    at('2026-03-06T00:00:00Z');
    const legacy = svc.tasks.create({ projectId: project.id, title: 'legacy', status: 'done' });
    sqlite.prepare('delete from activity where task_id = ?').run(legacy.id);
    // Rows of the task finished before the window are unreadable: building the window must not touch them.
    sqlite.prepare(`update activity set payload = '{' where task_id = ?`).run(old.id);

    const c = svc.changelog.build(project.id, { since: '2026-03-03', until: '2026-03-07', includeSubtasks: true });
    expect(c.entries.map((e) => e.title)).toEqual(['legacy', 'reopened']);
    expect(c.entries[1]).toMatchObject({
      completedAt: '2026-03-05T00:00:00.000Z',
      completedBy: 'alice',
      subtasks: [{ title: 's', status: 'done' }],
    });
    expect(() => svc.changelog.build(project.id)).toThrow();
  });

  it('counts open subtasks and lists only done subtasks with includeSubtasks', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', subtasks: ['one', 'two', 'three'] });
    const subs = svc.tasks.get(t.id)!.subtasks;
    svc.subtasks.update(subs[1]!.id, { status: 'done' });
    svc.tasks.update(t.id, { status: 'done' });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({ openSubtasks: 2 });
    expect(svc.changelog.build(project.id, { includeSubtasks: true }).entries[0]!.subtasks).toEqual([
      { title: 'two', status: 'done' },
    ]);
  });

  it('includes archived tasks by default; includeArchived false leaves them out', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'old', status: 'done' });
    svc.tasks.update(t.id, { archived: true });
    expect(svc.changelog.build(project.id).entries[0]).toMatchObject({ title: 'old', archived: true });
    expect(svc.changelog.build(project.id, { includeArchived: false }).total).toBe(0);
  });

  it('carries linked commits', () => {
    const { project } = setup();
    const t = svc.tasks.create({ projectId: project.id, title: 'T', status: 'done' });
    svc.tasks.addLinks(t.id, { commits: ['abcdef1234567890abcdef1234567890abcdef12'] });
    expect(svc.changelog.build(project.id).entries[0]!.commits).toEqual(['abcdef1234567890abcdef1234567890abcdef12']);
  });

  it('unknown project throws NotFoundError', () => {
    expect(() => svc.changelog.build('nope')).toThrow(NotFoundError);
  });

  it('writes no activity and emits no events', () => {
    const { project } = setup();
    svc.tasks.create({ projectId: project.id, title: 'T', status: 'done' });
    const count = () => (sqlite.prepare('select count(*) as n from activity').get() as { n: number }).n;
    const before = count();
    events.length = 0;
    svc.changelog.build(project.id, { includeSubtasks: true });
    expect(count()).toBe(before);
    expect(events).toEqual([]);
  });
});

describe('renderChangelogMarkdown', () => {
  const base = (over: Partial<ProjectChangelog> = {}): ProjectChangelog => ({
    project: { id: 'p', name: 'Demo' },
    since: null,
    until: null,
    generatedAt: '2026-03-10T00:00:00.000Z',
    total: 0,
    entries: [],
    ...over,
  });
  const entry = (over: Partial<ProjectChangelog['entries'][number]>) => ({
    taskId: 't',
    title: 'Task',
    completedAt: '2026-03-02T10:00:00.000Z',
    completedBy: null,
    summary: null,
    summarySource: null,
    remaining: '',
    commits: [],
    files: [],
    openSubtasks: 0,
    archived: false,
    dueDate: null,
    ...over,
  });

  it('groups by UTC date, newest first, with agent suffix, summary, commits and markers', () => {
    const md = renderChangelogMarkdown(
      base({
        since: '2026-03-01T00:00:00.000Z',
        until: '2026-03-07T23:59:59.999Z',
        total: 3,
        entries: [
          entry({
            taskId: 'a',
            title: 'Add *dark* mode',
            completedAt: '2026-03-03T23:30:00.000Z',
            completedBy: 'claude-3',
            summary: 'Switched Tailwind.\n\n\n\nToggle in header.',
            summarySource: 'handoff',
            commits: ['abcdef1234567890', 'fedcba9'],
            subtasks: [{ title: 'Wire toggle', status: 'done' }],
          }),
          entry({
            taskId: 'b',
            title: 'Fix SSE reconnect',
            completedAt: '2026-03-03T01:00:00.000Z',
            openSubtasks: 2,
            dueDate: '2026-03-04',
          }),
          entry({ taskId: 'c', title: 'Older', openSubtasks: 1 }),
        ],
      }),
    );
    expect(md).toBe(
      [
        '# Changelog: Demo',
        '',
        '_Completed 2026-03-01 to 2026-03-07 · 3 tasks_',
        '',
        '## 2026-03-03',
        '',
        '- **Add \\*dark\\* mode** (claude-3)',
        '  Switched Tailwind.',
        '',
        '  Toggle in header.',
        '  Commits: `abcdef1`, `fedcba9`',
        '  - [x] Wire toggle',
        '- **Fix SSE reconnect** _(due 2026-03-04)_',
        '  _(2 subtasks not done)_',
        '',
        '## 2026-03-02',
        '',
        '- **Older**',
        '  _(1 subtask not done)_',
        '',
      ].join('\n'),
    );
  });

  it('renders the empty-range line', () => {
    expect(renderChangelogMarkdown(base())).toBe(
      '# Changelog: Demo\n\n_Completed (all time) · 0 tasks_\n\n_No completed tasks in this range._\n',
    );
  });

  it('header variants', () => {
    const header = (since: string | null, until: string | null) =>
      renderChangelogMarkdown(base({ since, until })).split('\n')[2];
    expect(header('2026-03-01T00:00:00.000Z', null)).toBe('_Completed since 2026-03-01 · 0 tasks_');
    expect(header(null, '2026-03-07T23:59:59.999Z')).toBe('_Completed through 2026-03-07 · 0 tasks_');
    expect(header('2026-03-01T12:30:00.000Z', null)).toBe('_Completed since 2026-03-01T12:30:00Z · 0 tasks_');
  });

  it('is deterministic (no generatedAt) and ends with a newline', () => {
    const c = base({ total: 1, entries: [entry({ title: 'X', summary: 'S' })] });
    const md = renderChangelogMarkdown(c);
    expect(renderChangelogMarkdown({ ...c, generatedAt: '2030-01-01T00:00:00.000Z' })).toBe(md);
    expect(md.endsWith('\n')).toBe(true);
    expect(md).not.toContain('\r');
    expect(md).toContain('_Completed (all time) · 1 task_');
  });
});

describe('changelog cost', () => {
  it('prices each entry from its subtask effort, totals them and shows cost in Markdown only when priced', () => {
    const { project } = setup();
    const priced = svc.tasks.create({ projectId: project.id, title: 'Priced', subtasks: ['a'] });
    const plain = svc.tasks.create({ projectId: project.id, title: 'Plain' });
    svc.subtasks.update(priced.subtasks[0]!.id, {
      effort: { seconds: 1, inputTokens: 1_000_000, model: 'claude-haiku-4-5' },
    });
    svc.tasks.update(priced.id, { status: 'done' });
    svc.tasks.update(plain.id, { status: 'done' });
    const log = ProjectChangelogSchema.parse(svc.changelog.build(project.id));
    expect(log.entries.find((e) => e.taskId === priced.id)!.costUsd).toBe(1);
    expect(log.entries.find((e) => e.taskId === plain.id)!.costUsd).toBeNull();
    expect(log.costUsd).toBe(1);
    const md = renderChangelogMarkdown(log);
    expect(md).toContain('_Cost: ~$1.00_');
    expect(md.match(/_Cost:/g)).toHaveLength(1);
    expect(md).toContain('2 tasks · ~$1.00_');
    expect(
      renderChangelogMarkdown({ ...log, costUsd: null, entries: log.entries.map((e) => ({ ...e, costUsd: null })) }),
    ).not.toContain('Cost');
  });
});
