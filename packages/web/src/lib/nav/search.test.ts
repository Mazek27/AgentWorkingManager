import {
  type Agent,
  SEARCH_MARK_END as E,
  type ProjectWithCounts,
  SEARCH_MARK_START as S,
  type SearchHit,
} from '@awm/shared';
import { describe, expect, it } from 'vitest';
import {
  alertSource,
  filterActions,
  firstAlert,
  hitHref,
  itemHref,
  itemTask,
  matchAgents,
  matchProjects,
  moveCursor,
  paletteGroups,
  plainText,
  searchUrl,
  semanticFallback,
  splitMarks,
  taskActions,
  toggleLabel,
} from './search';

describe('searchUrl', () => {
  it('sends the mode and omits kinds when none are picked', () => {
    expect(searchUrl('deploy board', 'fts')).toBe('/api/search?q=deploy%20board&mode=fts');
    expect(searchUrl('x', 'hybrid', [])).toBe('/api/search?q=x&mode=hybrid');
  });

  it('adds the kinds as a sorted comma list', () => {
    expect(searchUrl('x', 'hybrid', ['task', 'decision'])).toBe('/api/search?q=x&mode=hybrid&kinds=decision,task');
  });
});

const hit = (over: Partial<SearchHit>): SearchHit => ({
  kind: 'task',
  id: 't1',
  projectId: 'p1',
  projectName: 'AWM',
  taskId: 't1',
  taskTitle: 'Deploy',
  taskStatus: 'todo',
  archived: false,
  title: 'Deploy',
  snippet: '',
  fromName: null,
  ...over,
});
const project = (id: string, name: string) => ({ id, name }) as ProjectWithCounts;

describe('splitMarks / plainText', () => {
  it('splits at the mark characters', () => {
    expect(splitMarks(`a ${S}proxy${E} b ${S}x${E}`)).toEqual([
      { text: 'a ', mark: false },
      { text: 'proxy', mark: true },
      { text: ' b ', mark: false },
      { text: 'x', mark: true },
    ]);
    expect(splitMarks('')).toEqual([]);
    expect(plainText(`${S}Zażółć${E} gęślą`)).toBe('Zażółć gęślą');
  });
});

describe('hrefs', () => {
  it('task-bound hits open the task, messages and project notes the Notes tab, projects the board', () => {
    expect(hitHref(hit({ kind: 'subtask', id: 's1' }))).toBe('/projects/p1/tasks/t1');
    expect(hitHref(hit({ kind: 'message', id: 'm1', taskId: null }))).toBe('/projects/p1/notes');
    expect(hitHref(hit({ kind: 'decision', id: 'd1', taskId: null }))).toBe('/projects/p1/notes');
    expect(hitHref(hit({ kind: 'document', id: 'x1' }))).toBe('/projects/p1/tasks/t1');
    expect(hitHref(hit({ kind: 'comment', id: 'c1' }))).toBe('/projects/p1/tasks/t1#comment-c1');
    expect(itemHref({ type: 'project', key: 'project:p2', project: project('p2', 'x') })).toBe('/projects/p2');
  });
});

describe('matchProjects / paletteGroups', () => {
  const projects = [project('p1', 'AgentWorkingManager'), project('p2', 'Zażółć'), project('p3', 'docs')];
  it('matches every word, ignoring case and diacritics; empty lists all (capped)', () => {
    expect(matchProjects(projects, 'agent manager').map((p) => p.id)).toEqual(['p1']);
    expect(matchProjects(projects, 'ZAZ').map((p) => p.id)).toEqual(['p2']);
    expect(matchProjects(projects, '')).toHaveLength(3);
    expect(matchProjects(projects, '', 2)).toHaveLength(2);
  });
  it('lists projects first, then hits by kind in a fixed order, keeping the rank order inside a group', () => {
    const groups = paletteGroups(
      [projects[0]!],
      [
        hit({ kind: 'message', id: 'm1', taskId: null }),
        hit({ id: 't2' }),
        hit({ kind: 'subtask', id: 's1' }),
        hit({ id: 't1' }),
      ],
    );
    expect(groups.map((g) => [g.label, g.items.map((i) => i.key)])).toEqual([
      ['Projects', ['project:p1']],
      ['Tasks', ['task:t2', 'task:t1']],
      ['Subtasks', ['subtask:s1']],
      ['Messages', ['message:m1']],
    ]);
  });
});

describe('itemTask / moveCursor', () => {
  it('has a task for task-bound hits only', () => {
    expect(itemTask({ type: 'hit', key: 'k', hit: hit({ kind: 'note', id: 'n1', title: '' }) })).toEqual({
      taskId: 't1',
      projectId: 'p1',
      title: 'Deploy',
    });
    expect(
      itemTask({ type: 'hit', key: 'k', hit: hit({ kind: 'message', taskId: null, taskTitle: null }) }),
    ).toBeNull();
    expect(itemTask({ type: 'project', key: 'k', project: project('p1', 'x') })).toBeNull();
    expect(itemTask(undefined)).toBeNull();
  });
  it('clamps without wrapping', () => {
    expect(moveCursor(0, 3, -1)).toBe(0);
    expect(moveCursor(1, 3, 1)).toBe(2);
    expect(moveCursor(2, 3, 1)).toBe(2);
    expect(moveCursor(0, 0, 1)).toBe(-1);
  });
});

describe('taskActions', () => {
  const ctx = {
    task: { status: 'in_progress' as const, milestoneId: 'm1', labels: [{ id: 'l1' }] },
    milestones: [
      { id: 'm1', name: 'Infra' },
      { id: 'm2', name: 'Web' },
    ],
    labels: [
      { id: 'l1', name: 'bug' },
      { id: 'l2', name: 'docs' },
    ],
    showReview: false,
  };
  it('lists open, copy, statuses (in_review only with the gate), milestones (+ none) and labels with their state', () => {
    const actions = taskActions(ctx);
    expect(actions.map((a) => a.label)).toEqual([
      'Open task',
      'Copy task id',
      'Status: To do',
      'Status: In progress',
      'Status: Done',
      'Status: Blocked',
      'Milestone: Infra',
      'Milestone: Web',
      'Milestone: none',
      'Label: bug',
      'Label: docs',
    ]);
    expect(actions.find((a) => a.key === 'status:in_progress')).toMatchObject({ current: true });
    expect(actions.find((a) => a.key === 'milestone:m1')).toMatchObject({ current: true });
    expect(actions.find((a) => a.key === 'label:l1')).toMatchObject({ on: true });
    expect(actions.find((a) => a.key === 'label:l2')).toMatchObject({ on: false });
    expect(taskActions({ ...ctx, showReview: true }).some((a) => a.key === 'status:in_review')).toBe(true);
    expect(
      taskActions({ ...ctx, task: { ...ctx.task, milestoneId: null } }).some((a) => a.key === 'milestone:none'),
    ).toBe(false);
  });
  it('filters by every word and toggles labels', () => {
    expect(filterActions(taskActions(ctx), 'stat do').map((a) => a.key)).toEqual(['status:todo', 'status:done']);
    expect(toggleLabel([{ id: 'l1' }], 'l2')).toEqual(['l1', 'l2']);
    expect(toggleLabel([{ id: 'l1' }, { id: 'l2' }], 'l1')).toEqual(['l2']);
  });
});

describe('firstAlert', () => {
  const NOW = Date.parse('2026-10-13T12:00:00Z');
  const TODAY = '2026-10-13';
  const live = { lastSeenAt: '2026-10-13T11:59:30Z', staleAt: null };
  const idle = { lastSeenAt: '2026-10-13T10:00:00Z', staleAt: null };
  const task = (over: Partial<Parameters<typeof firstAlert>[0]> = {}) =>
    ({
      openQuestions: 0,
      orphaned: false,
      dueDate: null,
      status: 'in_progress',
      assignedAgent: null,
      ...over,
    }) as Parameters<typeof firstAlert>[0];
  const agent = (a: typeof live) => a as unknown as NonNullable<Parameters<typeof firstAlert>[0]['assignedAgent']>;

  it('is null when nothing applies', () => {
    expect(firstAlert(task(), TODAY, NOW)).toBeNull();
    expect(firstAlert(task({ assignedAgent: agent(live) }), TODAY, NOW)).toBeNull();
    expect(firstAlert(task({ dueDate: '2026-10-13' }), TODAY, NOW)).toBeNull();
    // Done tasks are never overdue; only in-progress tasks flag an idle agent.
    expect(firstAlert(task({ status: 'done', dueDate: '2026-10-01' }), TODAY, NOW)).toBeNull();
    expect(firstAlert(task({ status: 'todo', assignedAgent: agent(idle) }), TODAY, NOW)).toBeNull();
  });

  it('picks needs input > orphaned > overdue > agent idle', () => {
    const all = { openQuestions: 2, orphaned: true, dueDate: '2026-10-01', assignedAgent: agent(idle) };
    expect(firstAlert(task(all), TODAY, NOW)).toBe('needs_input');
    expect(firstAlert(task({ ...all, openQuestions: 0 }), TODAY, NOW)).toBe('orphaned');
    expect(firstAlert(task({ ...all, openQuestions: 0, orphaned: false }), TODAY, NOW)).toBe('overdue');
    expect(firstAlert(task({ ...all, openQuestions: 0, orphaned: false, dueDate: null }), TODAY, NOW)).toBe(
      'agent_idle',
    );
  });
});

describe('matchAgents / agent items', () => {
  const agent = (id: string, name: string) =>
    ({ id, name, lastSeenAt: '2026-10-13T12:00:00Z', staleAt: null }) as Agent;
  const agents = [agent('a1', 'claude-code-cc0d5a'), agent('a2', 'Zoë reviewer'), agent('a3', 'claude-code-7ae344')];

  it('matches every word, folds diacritics, lists none for an empty query and caps the list', () => {
    expect(matchAgents(agents, '')).toEqual([]);
    expect(matchAgents(agents, '  ')).toEqual([]);
    expect(matchAgents(agents, 'zoe').map((a) => a.id)).toEqual(['a2']);
    expect(matchAgents(agents, 'CLAUDE 7ae').map((a) => a.id)).toEqual(['a3']);
    expect(matchAgents(agents, 'claude', 1).map((a) => a.id)).toEqual(['a1']);
  });

  it('puts the Agents group between Projects and the hits; an agent opens /agents and has no task actions', () => {
    const groups = paletteGroups([project('p1', 'AWM')], [hit({})], [agents[0]!]);
    expect(groups.map((g) => g.label)).toEqual(['Projects', 'Agents', 'Tasks']);
    const item = groups[1]!.items[0]!;
    expect(item.key).toBe('agent:a1');
    expect(itemHref(item)).toBe('/agents');
    expect(itemTask(item)).toBeNull();
    expect(paletteGroups([], [hit({})]).map((g) => g.label)).toEqual(['Tasks']);
  });
});

describe('semanticFallback', () => {
  it('is true only for a hybrid request answered with fts', () => {
    expect(semanticFallback('hybrid', { mode: 'fts' })).toBe(true);
    expect(semanticFallback('hybrid', { mode: 'hybrid' })).toBe(false);
    expect(semanticFallback('hybrid', {})).toBe(false);
    expect(semanticFallback('hybrid', undefined)).toBe(false);
    expect(semanticFallback('fts', { mode: 'fts' })).toBe(false);
  });
});

describe('alertSource', () => {
  const base = {
    kind: 'task',
    id: 't1',
    projectId: 'p1',
    projectName: 'P',
    taskId: 't1',
    taskStatus: 'todo',
    archived: false,
  } as unknown as SearchHit;
  it('maps the hit data', () => {
    expect(alertSource({ ...base, openQuestions: 0, orphaned: true, dueDate: '2020-01-01' })).toMatchObject({
      openQuestions: 0,
      orphaned: true,
      dueDate: '2020-01-01',
      status: 'todo',
      assignedAgent: null,
    });
  });
  it('has no alert for a hit without alert data', () => {
    expect(alertSource(base)).toBeUndefined();
  });
  it('has no alert without a taskStatus or taskId', () => {
    expect(alertSource({ ...base, openQuestions: 1, taskStatus: null })).toBeUndefined();
    expect(alertSource({ ...base, openQuestions: 1, taskId: null })).toBeUndefined();
  });
});
