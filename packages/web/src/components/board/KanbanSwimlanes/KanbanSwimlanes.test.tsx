import type { BoardGrouping, CustomField, Status, TaskWithCounts, WorkerCurrentRun } from '@awm/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KanbanBoard } from '@/components/board/KanbanBoard';
import { collapsedLanesKey } from '@/lib/tasks/collapsedLanes';
import { renderStatic } from '@/test/renderStatic';
import { applyDrop, withPendingDrops } from './pending';
import { type ActiveCard, dropFor } from './useSwimlaneDrag';

const ts = '2026-10-08T00:00:00.000Z';
const task = (id: string, extra: Partial<TaskWithCounts> = {}): TaskWithCounts =>
  ({
    id,
    projectId: 'p1',
    title: `Task ${id}`,
    status: 'todo',
    assignedAgentId: null,
    position: 1,
    createdAt: ts,
    updatedAt: ts,
    dodCheck: null,
    archivedAt: null,
    externalRef: null,
    deletedAt: null,
    milestoneId: null,
    priority: 'p2',
    subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 },
    criteriaCounts: { total: 0, done: 0 },
    assignedAgent: null,
    blockedBy: [],
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    prCount: 0,
    estimate: null,
    actualMinutes: null,
    hasNotes: false,
    hasHandoff: true,
    labels: [],
    ...extra,
  }) as TaskWithCounts;

const bug = { id: 'l1', name: 'bug', color: 'red' as const };
const ui = { id: 'l2', name: 'ui', color: 'blue' as const };
const agents = [{ id: 'a1', name: 'worker-1', removedAt: null }];
const tasks = [
  task('t1', { assignedAgentId: 'a1', status: 'in_progress', labels: [bug, ui] }),
  task('t2', { labels: [bug] }),
  task('t3', { status: 'done' }),
];
const statuses: readonly Status[] = ['todo', 'in_progress', 'blocked', 'done'];

const sev = {
  id: 'fSev',
  name: 'Severity',
  type: 'choice',
  required: true,
  archivedAt: null,
  position: 1,
  options: [
    { id: 'oHi', name: 'high', color: 'red' },
    { id: 'oLo', name: 'low', color: 'green' },
  ],
} as unknown as CustomField;

const render = (group: BoardGrouping, workerRuns?: ReadonlyMap<string, WorkerCurrentRun>) =>
  renderStatic(
    <KanbanBoard
      projectId="p1"
      tasks={tasks}
      workerRuns={workerRuns}
      disabled={false}
      statuses={statuses}
      group={group}
      agents={agents}
      labels={[bug, ui]}
      milestones={[]}
      fields={[sev]}
    />,
  );

/** The markup of one row (`<section aria-label="<title> (<n>)">` .. its end). */
const rowOf = (html: string, label: string) => {
  const start = html.indexOf(`<section aria-label="${label}"`);
  if (start < 0) return null;
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
};

afterEach(() => vi.unstubAllGlobals());

describe('KanbanSwimlanes', () => {
  it('shows the exact count without + from laneIndex while a column has more pages', () => {
    const idx = (id: string, assignedAgentId: string | null) => ({
      id,
      status: 'todo' as const,
      assignedAgentId,
      priority: 'p2' as const,
      milestoneId: null,
      labelIds: [],
    });
    const html = renderStatic(
      <KanbanBoard
        projectId="p1"
        tasks={tasks}
        disabled={false}
        statuses={statuses}
        group="agent"
        agents={agents}
        labels={[bug, ui]}
        milestones={[]}
        partial={{ todo: true }}
        laneIndex={[idx('t1', 'a1'), idx('t2', null), idx('t3', null), idx('t4', null), idx('t5', null)]}
      />,
    );
    expect(rowOf(html, 'Unassigned (4)')).not.toBeNull();
    expect(html).not.toContain('Unassigned (4+)');
    expect(html).not.toContain('(1+)');
  });

  it('keeps the flat board for group none', () => {
    const html = render('none');
    expect(html).not.toContain('data-lane-row');
    expect(html).toContain('aria-label="To do (1)"');
  });

  it('renders one row per agent lane with counts, cells per status and an expanded chevron', () => {
    const html = render('agent');
    const worker = rowOf(html, 'worker-1 (1)');
    const unassigned = rowOf(html, 'Unassigned (2)');
    expect(worker).not.toBeNull();
    expect(unassigned).not.toBeNull();
    expect(worker).toContain('aria-expanded="true"');
    expect(worker).toContain('aria-controls="swimlane-agent-a1"');
    expect(worker!.match(/data-lane="agent:a1"/g)).toHaveLength(statuses.length);
    expect(worker).toContain('Task t1');
    expect(unassigned).toContain('Task t2');
    expect(unassigned).toContain('Task t3');
    expect(html).toContain('data-swimlane-header');
  });

  it('shows a task with two labels in both label rows, and the others under No label', () => {
    const html = render('label');
    expect(rowOf(html, 'bug (2)')).toContain('Task t1');
    expect(rowOf(html, 'bug (2)')).toContain('Task t2');
    expect(rowOf(html, 'ui (1)')).toContain('Task t1');
    expect(rowOf(html, 'No label (1)')).toContain('Task t3');
  });

  it('always shows the four priority rows', () => {
    const html = render('priority');
    for (const p of ['P0', 'P1', 'P2', 'P3']) expect(html).toContain(`>${p}<`);
    expect(rowOf(html, 'P2 Normal (3)')).not.toBeNull();
    expect(rowOf(html, 'P0 Urgent (0)') ?? html).toContain('bg-red-solid text-white');
    expect(rowOf(html, 'P2 Normal (3)')).toContain('rounded-[4px]');
  });

  it('renders field rows per option (option chip) with No <field> last, counted from the index fields', () => {
    const withSev = [
      task('t1', { fields: { fSev: 'oLo' } }),
      task('t2', { fields: {} }),
      task('t3', { status: 'done', fields: { fSev: 'oLo' } }),
    ];
    const idx = (id: string, fields: Record<string, string | boolean>) => ({
      id,
      status: 'todo' as const,
      assignedAgentId: null,
      priority: 'p2' as const,
      milestoneId: null,
      labelIds: [],
      fields,
    });
    const html = renderStatic(
      <KanbanBoard
        projectId="p1"
        tasks={withSev}
        disabled={false}
        statuses={statuses}
        group="field:fSev"
        fields={[sev]}
        partial={{ todo: true }}
        laneIndex={[idx('t1', { fSev: 'oLo' }), idx('t2', {}), idx('t3', { fSev: 'oLo' }), idx('t4', { fSev: 'oHi' })]}
      />,
    );
    const high = rowOf(html, 'high (1)');
    expect(high).not.toBeNull();
    expect(high).toContain('aria-controls="swimlane-field-fSev-oHi"');
    expect(high!.match(/data-lane="field.fSev:oHi"/g)).toHaveLength(statuses.length);
    expect(rowOf(html, 'low (2)')).toContain('Task t3');
    expect(rowOf(html, 'No Severity (1)')).toContain('Task t2');
    expect(html.indexOf('aria-label="low (2)"')).toBeLessThan(html.indexOf('aria-label="No Severity (1)"'));
  });

  it('renders no rows for a field grouping whose field is unknown (the Board passes the effective grouping)', () => {
    const html = renderStatic(
      <KanbanBoard
        projectId="p1"
        tasks={tasks}
        disabled={false}
        statuses={statuses}
        group="field:nope"
        fields={[sev]}
      />,
    );
    expect(html).not.toContain('data-lane-row');
  });

  it('renders a collapsed row (remembered per browser) as its header only', () => {
    const store: Record<string, string> = { [collapsedLanesKey('p1', 'agent')]: '["agent:none"]' };
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => void (store[k] = v),
    });
    const html = render('agent');
    const unassigned = rowOf(html, 'Unassigned (2)')!;
    expect(unassigned).toContain('aria-expanded="false"');
    expect(unassigned).not.toContain('Task t2');
    expect(rowOf(html, 'worker-1 (1)')).toContain('Task t1');
  });

  it('shows the worker phase chip under a card with an open worker run, in every row of that card', () => {
    const run: WorkerCurrentRun = {
      id: 'r1',
      agentId: 'a1',
      projectId: 'p1',
      taskId: 't1',
      attempt: 1,
      phase: 'gates',
      phaseAt: new Date().toISOString(),
      lastOutputAt: null,
      branch: null,
      worktree: null,
      sessionId: null,
      prUrl: null,
      outcome: null,
      exitCode: null,
      taskKey: null,
      error: null,
      escalated: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      taskTitle: 'Task t1',
    };
    const html = render('label', new Map([['t1', run]]));
    for (const row of ['bug (2)', 'ui (1)']) {
      expect(rowOf(html, row)).toContain('data-worker-run="r1"');
      expect(rowOf(html, row)).toContain('data-phase="gates"');
    }
    expect(html.split('data-worker-run=').length - 1).toBe(2);
    expect(render('label')).not.toContain('data-worker-run');
  });
});

describe('swimlane drops', () => {
  const active = (t: TaskWithCounts, laneKey: string, laneValue: string | null): ActiveCard => ({
    id: `${laneKey}|${t.id}`,
    task: t,
    laneKey,
    laneValue,
  });

  it('refuses the Unassigned x In progress cell and patches agent + status elsewhere', () => {
    const card = active(tasks[0], 'agent:a1', 'a1');
    expect(dropFor('agent', card, 'cell:in_progress:agent:none')).toEqual({
      refuse: 'An in-progress task needs an agent',
    });
    expect(dropFor('agent', card, 'cell:todo:agent:none')).toEqual({
      patch: { status: 'todo', assignedAgentId: null },
    });
    expect(dropFor('agent', card, 'cell:in_progress:agent:a1')).toBeNull();
    expect(dropFor('agent', card, 'not-a-cell')).toBeNull();
  });

  it('field rows: sets fieldValues, refuses the No <field> row of a required field', () => {
    const card = active(task('t9', { fields: { fSev: 'oHi' } }), 'field.fSev:oHi', 'oHi');
    const ctx = { fields: [sev] };
    expect(dropFor('field:fSev', card, 'cell:done:field.fSev:oLo', ctx)).toEqual({
      patch: { status: 'done', fieldValues: { fSev: 'oLo' } },
    });
    expect(dropFor('field:fSev', card, 'cell:todo:field.fSev:none', ctx)).toEqual({ refuse: 'Severity is required' });
    expect(dropFor('field:fSev', card, 'cell:todo:field.fSev:oHi', ctx)).toBeNull();
  });

  it('sprint rows: sets sprintId (Backlog = null), refuses a completed sprint; applyDrop follows the patch', () => {
    const card = active(task('t9', { sprintId: 'sa' }), 'sprint:sa', 'sa');
    const ctx = {
      sprints: [
        { id: 'sa', name: 'S1', state: 'active' as const, startDate: '2026-09-01' },
        { id: 'sc', name: 'S0', state: 'completed' as const, startDate: '2026-08-01' },
      ],
    };
    expect(dropFor('sprint', card, 'cell:todo:sprint:none', ctx)).toEqual({ patch: { sprintId: null } });
    expect(dropFor('sprint', card, 'cell:todo:sprint:sc', ctx)).toEqual({ refuse: 'Sprint S0 is completed' });
    expect(applyDrop(card.task, { sprintId: null }, []).sprintId).toBeNull();
    expect(applyDrop(card.task, { sprintId: 'sc' }, []).sprintId).toBe('sc');
    expect(applyDrop(card.task, { status: 'done' }, []).sprintId).toBe('sa');
  });

  it('applies a pending field drop to the task fields (null removes the value)', () => {
    const t = task('t9', { fields: { fSev: 'oHi', other: 3 } });
    expect(applyDrop(t, { fieldValues: { fSev: 'oLo' } }, []).fields).toEqual({ fSev: 'oLo', other: 3 });
    expect(applyDrop(t, { fieldValues: { fSev: null } }, []).fields).toEqual({ other: 3 });
    expect(applyDrop(t, { fieldValues: { flag: false } }, []).fields).toEqual({ fSev: 'oHi', other: 3, flag: false });
    expect(t.fields).toEqual({ fSev: 'oHi', other: 3 });
  });

  it('applies a pending drop so the card sits in its target cell until the PATCH settles', () => {
    const moved = applyDrop(tasks[1], { status: 'blocked', labelIds: ['l2'], milestoneId: 'm1', priority: 'p0' }, [
      bug,
      ui,
    ]);
    expect(moved).toMatchObject({ status: 'blocked', labels: [ui], milestoneId: 'm1', priority: 'p0' });
    expect(withPendingDrops(tasks, new Map(), [])).toBe(tasks);
    const shown = withPendingDrops(tasks, new Map([['t3', { assignedAgentId: 'a1' }]]), []);
    expect(shown[2].assignedAgentId).toBe('a1');
    expect(shown[0]).toBe(tasks[0]);
  });
});
