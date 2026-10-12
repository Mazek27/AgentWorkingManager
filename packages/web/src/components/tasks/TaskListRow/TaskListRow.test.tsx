import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { Agent } from '@awm/shared';
import { selectedRowClass } from '@/components/ui/Card';
import type { ChipTask } from '@/components/tasks/TaskChips';
import { TaskListRow } from './TaskListRow';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const agent = (name: string, lastSeenMsAgo = 1_000): Agent => ({
  id: 'a1',
  name,
  projectId: 'p1',
  sessionLabel: null,
  role: null,
  registeredAt: iso(3_600_000),
  lastSeenAt: iso(lastSeenMsAgo),
  staleAt: null,
  removedAt: null,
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
  archivedAt: null,
  externalRef: null,
  deletedAt: null,
  milestoneId: null,
  priority: 'p2',
  subtaskCounts: { total: 5, todo: 2, in_progress: 0, blocked: 0, done: 3 },
  assignedAgent: null,
  blockedBy: [],
  isReady: true,
  hasNotes: false,
  orphaned: false,
  openQuestions: 0,
  prCount: 0,
  estimate: null,
  actualMinutes: null,
  labels: [],
  ...extra,
});

const render = (t: ChipTask, props: { selected?: boolean; reorderable?: boolean } = {}) =>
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
    expect(html).toContain('3 / 5');
    expect(html).toContain('4m ago');
    // No delete button on rows (it lives on the task page).
    expect(html).not.toContain('Move to trash');
  });

  it('shows "Unassigned" (muted) without an agent, and the dot + name with one', () => {
    expect(render(task())).toContain('Unassigned');
    const html = render(task({ assignedAgent: agent('worktree-ui') }));
    expect(html).toContain('worktree-ui');
    expect(html).not.toContain('Unassigned');
    // The live dot (the Done chip's bg-green-chip is not it).
    expect(html).toContain('animate-ping');
  });

  it('shows the notes icon in the chip column when the task has notes', () => {
    expect(render(task({ hasNotes: true }))).toContain('aria-label="Has notes"');
    expect(render(task())).not.toContain('Has notes');
  });

  it('marks the selected row with the inset bar and aria-current', () => {
    const html = render(task(), { selected: true });
    expect(html).toContain(selectedRowClass);
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-selected="true"');
    const plain = render(task());
    expect(plain).not.toContain(selectedRowClass);
    expect(plain).not.toContain('aria-current');
  });

  it('renders done tasks in the body colour without the agent dot, and links straight to an open question', () => {
    const done = render(task({ status: 'done', assignedAgent: agent('main'), subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 } }));
    expect(done).toContain('text-fg-body');
    expect(done).toContain('main');
    expect(done).not.toContain('animate-ping');
    expect(done).toContain('Done');
    expect(render(task({ openQuestions: 1 }))).toContain('href="/projects/p1/tasks/t1?focus=question"');
  });

  it('keeps the columns aligned with an inert handle glyph while reordering is off', () => {
    // Outside a SortableList the real handle renders nothing; the placeholder only shows when reordering is off.
    expect(render(task(), { reorderable: false })).toContain('Clear the filters to reorder');
    expect(render(task())).not.toContain('Clear the filters to reorder');
  });
});