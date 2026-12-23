import type { CustomField } from '@awm/shared';
import { type Agent, addDays } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ChipTask } from '@/components/tasks/TaskChips';
import { FieldDefsContext } from '@/components/tasks/TaskChips';
import { localToday } from '@/lib/tasks/dueDate';
import { TaskListRow } from './TaskListRow';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (name: string, lastSeenMsAgo = 1_000): Agent => ({
  id: 'a1',
  name,
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: iso(3_600_000),
  lastSeenAt: iso(lastSeenMsAgo),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
});

const task = (extra: Partial<ChipTask> = {}): ChipTask => ({
  id: 't1',
  projectId: 'p1',
  title: 'Session timeline: zoom to range',
  status: 'in_progress',
  assignedAgentId: null,
  position: 1,
  createdAt: iso(7_200_000),
  updatedAt: iso(4 * 60_000),
  dodCheck: null,
  gateCheck: null,
  archivedAt: null,
  externalRef: null,
  deletedAt: null,
  milestoneId: null,
  sprintId: null,
  priority: 'p2',
  subtaskCounts: { total: 5, todo: 2, in_progress: 0, blocked: 0, done: 3 },
  criteriaCounts: { total: 0, done: 0 },
  assignedAgent: null,
  blockedBy: [],
  isReady: true,
  hasNotes: false,
  hasHandoff: true,
  orphaned: false,
  openQuestions: 0,
  prCount: 0,
  prState: null,
  prChecks: null,
  estimate: null,
  subtaskModels: { fable: 0, opus: 0, sonnet: 0, haiku: 0, none: 0 },
  dueDate: null,
  actualMinutes: null,
  labels: [],
  parentId: null,
  childCounts: { total: 0, done: 0 },
  ...extra,
});

const render = (
  t: ChipTask,
  props: {
    reorderable?: boolean;
    reorderHint?: string;
    selection?: { selected: boolean; onToggle: (shift: boolean) => void };
  } = {},
) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <TaskListRow task={t} {...props} />
    </MemoryRouter>,
  );

describe('TaskListRow', () => {
  it('links the row to the task page with the title, a status chip, the progress and the time', () => {
    const html = render(task());
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Session timeline: zoom to range');
    expect(html).toContain('In progress');
    expect(html).toContain('bg-accent-chip');
    expect(html).not.toContain('3 / 5');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('4m ago');
    // Fixed columns on md+: chips 210px, status 96px, agent 130px, time 70px right-aligned at 12px.
    // min-w-0: a wide chip (`waiting on 1: <title>`) truncates inside the track instead of widening it (AWM-455).
    expect(html).toContain('md:min-w-0 md:flex-[0_0_210px]');
    expect(html).toContain('md:w-24');
    expect(html).toContain('md:w-[130px]');
    expect(html).toContain('md:w-[70px] md:text-right');
    expect(html).toContain('text-[12px]');
    // No delete button on rows (it lives on the task page).
    expect(html).not.toContain('Move to trash');
  });

  it('renders a selection checkbox outside the link only with `selection`, highlighting a selected row', () => {
    expect(render(task())).not.toContain('role="checkbox"');
    const html = render(task(), { selection: { selected: true, onToggle: () => {} } });
    expect(html).toContain('aria-label="Select Session timeline: zoom to range"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('bg-accent-row');
    // A sibling before the link, so a click on it never navigates; not part of the drag handle.
    expect(html.indexOf('role="checkbox"')).toBeLessThan(html.indexOf('<a '));
  });

  it('shows an overdue chip for an open task past its due date, none when done', () => {
    const past = addDays(localToday(), -4);
    expect(render(task({ dueDate: past }))).toContain('4d overdue');
    expect(render(task({ dueDate: past, status: 'done' }))).not.toContain('overdue');
  });

  it('shows "Unassigned" (muted) without an agent, and the dot + name with one', () => {
    expect(render(task())).toContain('Unassigned');
    const html = render(task({ assignedAgent: agent('worktree-ui') }));
    expect(html).toContain('worktree-ui');
    expect(html).not.toContain('Unassigned');
    // The live dot (the Done chip's bg-green-chip is not it).
    expect(html).toContain('bg-green');
    // Live agent: body colour; stale or none: muted.
    expect(html).toContain('text-fg-body');
    const stale = render(task({ assignedAgent: { ...agent('old-one'), staleAt: iso(1_000) } }));
    expect(stale).not.toContain('text-fg-body');
    expect(render(task())).not.toContain('text-fg-body');
  });

  it('shows the notes icon in the chip column when the task has notes', () => {
    expect(render(task({ hasNotes: true }))).toContain('aria-label="Has notes"');
    expect(render(task())).not.toContain('Has notes');
  });

  it('renders done tasks in the body colour without the agent dot, and links straight to an open question', () => {
    const done = render(
      task({
        status: 'done',
        assignedAgent: agent('main'),
        subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 },
      }),
    );
    expect(done).toContain('text-fg-body');
    expect(done).toContain('main');
    expect(done).not.toContain('role="img"');
    expect(done).toContain('Done');
    expect(render(task({ openQuestions: 1 }))).toContain('href="/projects/p1/tasks/t1?focus=question"');
  });

  it('keeps the columns aligned with an inert handle glyph while reordering is off', () => {
    // Outside a SortableList the real handle renders nothing; the placeholder only shows when reordering is off.
    expect(render(task(), { reorderable: false })).toContain('Clear the filters to reorder');
    expect(render(task())).not.toContain('Clear the filters to reorder');
    expect(render(task(), { reorderable: false, reorderHint: 'Sort by board order to reorder' })).toContain(
      'Sort by board order to reorder',
    );
  });
});

const fts = '2026-10-08T00:00:00.000Z';
const fbase = { projectId: 'p1', filterable: false, required: false, archivedAt: null, createdAt: fts, updatedAt: fts };
const sevField: CustomField = {
  ...fbase,
  id: 'f1',
  name: 'Severity',
  type: 'choice',
  position: 1,
  onCard: true,
  inList: false,
  options: [
    { id: 'o1', name: 'low', color: 'green' },
    { id: 'o2', name: 'high', color: 'red' },
  ],
};
const dueField: CustomField = {
  ...fbase,
  id: 'f3',
  name: 'Due',
  type: 'text',
  position: 2,
  onCard: false,
  inList: true,
  options: [],
};
const _reqField: CustomField = {
  ...fbase,
  id: 'f4',
  name: 'Points',
  type: 'number',
  position: 3,
  required: true,
  onCard: false,
  inList: false,
  options: [],
};

describe('TaskListRow custom fields', () => {
  it('shows the values of inList fields only', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FieldDefsContext.Provider value={[sevField, dueField]}>
          <TaskListRow task={task({ fields: { f1: 'o2', f3: 'soon' } })} />
        </FieldDefsContext.Provider>
      </MemoryRouter>,
    );
    expect(html).toContain('Due: soon');
    expect(html).not.toContain('Severity');
  });
});
