import type { CustomField } from '@awm/shared';
import { addDays } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { FieldDefsContext, MilestoneNamesContext } from '@/components/tasks/TaskChips';
import { localToday } from '@/lib/tasks/dueDate';
import { renderStatic } from '@/test/renderStatic';
import { type CardTask, TaskCard } from './TaskCard';

const ts = '2026-10-08T00:00:00.000Z';
const task = (extra: Partial<CardTask> = {}): CardTask => ({
  id: 't1',
  projectId: 'p1',
  title: 'Priority stripe',
  status: 'todo',
  assignedAgentId: null,
  position: 1,
  createdAt: ts,
  updatedAt: ts,
  dodCheck: null,
  gateCheck: null,
  archivedAt: null,
  externalRef: null,
  deletedAt: null,
  milestoneId: null,
  sprintId: null,
  priority: 'p2',
  subtaskCounts: { total: 0, todo: 0, in_progress: 0, blocked: 0, done: 0 },
  criteriaCounts: { total: 0, done: 0 },
  assignedAgent: null,
  blockedBy: [],
  isReady: true,
  orphaned: false,
  openQuestions: 0,
  prCount: 0,
  prState: null,
  prChecks: null,
  estimate: null,
  subtaskModels: { fable: 0, opus: 0, sonnet: 0, haiku: 0, none: 0 },
  dueDate: null,
  actualMinutes: null,
  hasNotes: false,
  hasHandoff: true,
  labels: [],
  parentId: null,
  childCounts: { total: 0, done: 0 },
  ...extra,
});

const stripeOf = (html: string) =>
  /<span aria-hidden="true" data-priority-stripe="p[0-3]" class="absolute inset-y-0 left-0 w-\[3px\][^"]*"/.exec(
    html,
  )?.[0];

describe('TaskCard board variant', () => {
  it('has a decorative left stripe in the priority colour (none for p2) and the priority chip', () => {
    const urgent = renderStatic(<TaskCard task={task({ priority: 'p0' })} variant="board" />);
    expect(stripeOf(urgent)).toContain('bg-red-solid');
    expect(urgent).toContain('>P0<');
    expect(stripeOf(renderStatic(<TaskCard task={task({ priority: 'p1' })} variant="board" />))).toContain('bg-amber');
    expect(stripeOf(renderStatic(<TaskCard task={task({ priority: 'p3' })} variant="board" />))).toContain(
      'bg-dot-idle',
    );
    const normal = renderStatic(<TaskCard task={task()} variant="board" />);
    expect(stripeOf(normal)).toBeUndefined();
    expect(normal).not.toContain('>P2<');
  });

  it('shows an overdue chip on the card of an open task past its due date', () => {
    const past = addDays(localToday(), -1);
    expect(renderStatic(<TaskCard task={task({ dueDate: past })} variant="board" />)).toContain('1d overdue');
    expect(renderStatic(<TaskCard task={task({ dueDate: past, status: 'done' })} variant="board" />)).not.toContain(
      'overdue',
    );
  });

  it('shows the notes icon on the card when the task has notes', () => {
    expect(renderStatic(<TaskCard task={task({ hasNotes: true })} variant="board" />)).toContain(
      'aria-label="Has notes"',
    );
    expect(renderStatic(<TaskCard task={task()} variant="board" />)).not.toContain('Has notes');
  });

  it('shows the task key on every variant, the short id without one', () => {
    for (const variant of ['board', 'card', 'row'] as const) {
      expect(renderStatic(<TaskCard task={task({ key: 'AWM-12' })} variant={variant} />)).toContain('>AWM-12<');
      expect(renderStatic(<TaskCard task={task({ id: 'abcdefghijkl' })} variant={variant} />)).toContain('>abcdefgh<');
    }
  });

  it('board card of a done task without a handoff shows the "no handoff" chip', () => {
    expect(renderStatic(<TaskCard task={task({ status: 'done', hasHandoff: false })} variant="board" />)).toContain(
      'no handoff',
    );
    expect(renderStatic(<TaskCard task={task({ status: 'done' })} variant="board" />)).not.toContain('no handoff');
  });

  it('key row: key + avatar of the assigned agent; title alone; done cards slightly faded', () => {
    const agent = {
      id: 'a1',
      name: 'claude-code-1',
      lastSeenAt: new Date().toISOString(),
      staleAt: null,
    } as unknown as CardTask['assignedAgent'];
    const html = renderStatic(
      <TaskCard task={task({ key: 'AWM-9', assignedAgent: agent, assignedAgentId: 'a1' })} variant="board" />,
    );
    expect(html).toContain('data-agent-avatar');
    expect(html).toContain('>CC<');
    expect(html).toMatch(/<h3 class="text-sm leading-\[18px\] font-semibold break-words">Priority stripe<\/h3>/);
    expect(renderStatic(<TaskCard task={task()} variant="board" />)).not.toContain('data-agent-avatar');
    expect(renderStatic(<TaskCard task={task({ status: 'done' })} variant="board" />)).toContain('opacity-[.92]');
    expect(renderStatic(<TaskCard task={task()} variant="board" />)).not.toContain('opacity-[.92]');
  });

  it('shows the epic progress below the steps for a task with child tasks', () => {
    const epic = renderStatic(<TaskCard task={task({ childCounts: { total: 5, done: 2 } })} variant="board" />);
    expect(epic).toContain('aria-label="2 of 5 child tasks done"');
    expect(epic).toContain('Child tasks');
    expect(renderStatic(<TaskCard task={task()} variant="board" />)).not.toContain('child tasks done');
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

describe('TaskCard custom fields', () => {
  const withFields = (variant: 'board' | 'card') =>
    renderStatic(
      <FieldDefsContext.Provider value={[sevField, dueField]}>
        <TaskCard task={task({ fields: { f1: 'o2', f3: 'soon' } })} variant={variant} />
      </FieldDefsContext.Provider>,
    );

  it('shows the values of onCard fields only', () => {
    for (const variant of ['board', 'card'] as const) {
      const html = withFields(variant);
      expect(html).toContain('aria-label="Severity: high"');
      expect(html).not.toContain('Due: soon');
    }
  });

  it('shows nothing without field definitions in context', () => {
    expect(renderStatic(<TaskCard task={task({ fields: { f1: 'o2' } })} variant="board" />)).not.toContain('Severity');
  });
});

describe('TaskCard narrow variant', () => {
  const rich = (): CardTask =>
    task({
      key: 'AWM-9',
      status: 'in_progress',
      estimate: 'M',
      actualMinutes: 220,
      milestoneId: 'm1',
      labels: [
        { id: 'l1', name: 'web', color: 'blue' },
        { id: 'l2', name: 'ux', color: 'green' },
      ],
      subtaskModels: { fable: 0, opus: 1, sonnet: 2, haiku: 0, none: 0 },
    });
  const narrow = (extra: Partial<CardTask> = {}) =>
    renderStatic(
      <MilestoneNamesContext.Provider value={new Map([['m1', 'v1.0']])}>
        <TaskCard task={{ ...rich(), ...extra }} narrow />
      </MilestoneNamesContext.Provider>,
    );
  const wide = () =>
    renderStatic(
      <MilestoneNamesContext.Provider value={new Map([['m1', 'v1.0']])}>
        <TaskCard task={rich()} narrow={false} />
      </MilestoneNamesContext.Provider>,
    );

  it('moves the status chip to the top right beside the key', () => {
    const html = narrow();
    const head =
      /data-narrow[^>]*><div class="flex items-center justify-between[^>]*>(.*?)<\/div><h3/s.exec(html)?.[1] ?? '';
    expect(head).toContain('>AWM-9<');
    expect(head).toContain('In progress');
    expect(wide()).not.toContain('data-narrow');
  });

  it('drops the `est ` prefix of the estimate and keeps the model mix chip', () => {
    const html = narrow();
    expect(html).toContain('M · 3h40');
    expect(html).not.toContain('est M');
    expect(wide()).toContain('est M · 3h40');
    expect(html).toContain('opus');
  });

  it('folds milestone and labels into one Meta `+N` chip whose tip lists them', () => {
    const html = narrow();
    expect(html).toContain('>+3<');
    expect(html).toContain('data-tip="Milestone: v1.0 · Label: web · Label: ux"');
    expect(html).not.toContain('>v1.0<');
    expect(html).not.toContain('>web<');
    const desktop = wide();
    expect(desktop).toContain('>v1.0<');
    expect(desktop).toContain('>web<');
    expect(desktop).not.toContain('>+3<');
  });

  it('shows no fold chip when nothing folds', () => {
    expect(narrow({ milestoneId: null, labels: [] })).not.toContain('more detail');
  });
});

describe('TaskCard board narrow', () => {
  const t = () =>
    task({
      key: 'AWM-9',
      status: 'in_progress',
      assignedAgentId: 'a1',
      assignedAgent: {
        id: 'a1',
        name: 'agent-zed',
        projectId: 'p1',
        role: 'implementer',
        lastSeenAt: ts,
        createdAt: ts,
      } as never,
    });
  it('puts the status chip beside the key, drops the avatar and the footer', () => {
    const html = renderStatic(<TaskCard task={t()} variant="board" narrow />);
    expect(html).toContain('data-narrow');
    expect(html).toContain('In progress');
    expect(html).toContain('>AWM-9<');
    expect(html).not.toContain('agent-zed');
  });
  it('keeps the desktop board card unchanged', () => {
    const html = renderStatic(<TaskCard task={t()} variant="board" narrow={false} />);
    expect(html).not.toContain('data-narrow');
    expect(html).not.toContain('In progress');
  });
});

describe('TaskCard app type colour', () => {
  const typed = { id: 'a1', name: 'UI', color: 'teal' as const, inheritedFrom: null };
  it('colours the board card border and title by the effective type, also an inherited one', () => {
    for (const appType of [typed, { ...typed, inheritedFrom: 'epic' as const }]) {
      const html = renderStatic(<TaskCard task={task({ appType })} variant="board" />);
      expect(html).toContain('border-label-teal-fg');
      expect(html).toContain('text-label-teal-fg');
    }
  });
  it('colours the list row and leaves untyped cards unchanged', () => {
    expect(renderStatic(<TaskCard task={task({ appType: typed })} variant="row" />)).toContain('border-label-teal-fg');
    expect(renderStatic(<TaskCard task={task()} variant="board" />)).not.toContain('border-label-');
  });
});
