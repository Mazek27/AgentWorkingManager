import { type Agent, addDays, type CustomField } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { localToday } from '@/lib/tasks/dueDate';
import { renderStatic } from '@/test/renderStatic';
import { parentCandidates } from './ParentValue';
import { PropertyCard } from './PropertyCard';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const agent: Agent = {
  id: 'ag1',
  projectId: 'p1',
  name: 'worktree-ui',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: '2026-10-08T11:00:00.000Z',
  lastSeenAt: '2026-10-08T11:59:50.000Z',
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
};

function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 't1234567890',
    projectId: 'p1',
    title: 'GitHub import: map labels to templates',
    description: null,
    status: 'in_progress',
    assignedAgentId: null,
    notes: null,
    position: 1,
    createdAt: '2026-10-08T10:00:00.000Z',
    updatedAt: '2026-10-08T11:56:00.000Z',
    dodCheck: null,
    gateCheck: null,
    archivedAt: null,
    externalRef: null,
    deletedAt: null,
    milestoneId: null,
    sprintId: null,
    priority: 'p2',
    estimate: null,
    dueDate: null,
    actualMinutes: null,
    actualSource: null,
    subtaskCounts: { total: 4, todo: 2, in_progress: 1, done: 1, blocked: 0 },
    assignedAgent: null,
    blockedBy: [],
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    labels: [],
    summary: null,
    files: [],
    commits: [],
    subtasks: [],
    blockedByTasks: [],
    blocks: [],
    relations: [],
    questions: [],
    ...over,
  } as TaskDetail;
}

const noop = () => {};

/** The resting `Edit <name>` button's start tag ('' when missing). */
const editButton = (html: string, name: string) =>
  html.match(new RegExp(`<button[^>]*aria-label="Edit ${name}"[^>]*>`))?.[0] ?? '';

function card(t: TaskDetail, extra: Partial<Parameters<typeof PropertyCard>[0]> = {}) {
  return renderStatic(
    <PropertyCard
      task={t}
      now={NOW}
      milestones={[]}
      dependencyCandidates={[]}
      onStatusChange={noop}
      onPriorityChange={noop}
      onUnassign={noop}
      onAddDependency={noop}
      onRemoveDependency={noop}
      onMilestoneChange={noop}
      labels={[]}
      onLabelsChange={noop}
      {...extra}
    />,
  );
}

describe('PropertyCard', () => {
  it('shows Unassign only when an agent is assigned', () => {
    const unassigned = card(task());
    expect(unassigned).toContain('Unassigned');
    expect(unassigned).not.toContain('>Unassign<');

    const assigned = card(task({ assignedAgentId: agent.id, assignedAgent: agent }));
    expect(assigned).toContain('worktree-ui');
    expect(assigned).toContain('>Unassign<');
    expect(assigned).not.toContain('Unassigned');
  });

  it('shows the Budget row with the bar when a budget applies and an editable override with onBudgetChange', () => {
    expect(card(task())).not.toContain('for="task-budget"');
    const none = card(task(), { onBudgetChange: noop });
    expect(none).toContain('for="task-budget"');
    expect(editButton(none, 'budget')).toContain('id="task-budget"');
    const inherited = card(task({ budget: { limit: 5, spent: 4.1, pct: 82 } }));
    expect(inherited).toContain('project default');
    expect(inherited).toContain('of $5.00 (82%)');
    expect(editButton(inherited, 'budget')).toContain('disabled=""');
    const own = card(task({ budgetUsd: 5, budget: { limit: 5, spent: 5.5, pct: 110 } }), { onBudgetChange: noop });
    expect(own).toContain('>$5.00<');
    expect(own).toContain('data-tone="over"');
  });

  it('rests Status as its badge in an Edit status button (label points at it; disabled while pending)', () => {
    const html = card(task());
    expect(html).toContain('for="task-status"');
    const btn = editButton(html, 'status');
    expect(btn).toContain('id="task-status"');
    expect(btn).toContain('type="button"');
    expect(btn).not.toContain('disabled=""');
    // Resting: the State badge, no select trigger.
    expect(html).not.toContain('role="combobox"');
    expect(html).toMatch(/aria-label="Edit status"[^>]*>.*?font-semibold[^>]*>.*?In progress</);
    expect(editButton(card(task(), { pending: true }), 'status')).toContain('disabled=""');
    expect(card(task({ status: 'done' }))).toContain('>Done<');
  });

  it('rests Priority as the square chip plus its label (P2 drawn too)', () => {
    const urgent = card(task({ priority: 'p0' }));
    expect(urgent).toContain('for="task-priority"');
    expect(editButton(urgent, 'priority')).toContain('id="task-priority"');
    expect(urgent).toContain('data-tip="Priority: Urgent"');
    expect(urgent).toMatch(/>P0<\/span>.*?text-\[12px\] text-fg-body">Urgent</);
    const normal = card(task());
    expect(normal).toContain('data-tip="Priority: Normal"');
    expect(normal).toContain('>Normal<');
    expect(editButton(card(task(), { pending: true }), 'priority')).toContain('disabled=""');
  });

  it('rests Estimate as `est L · 3h40` (or none), editable only with a callback', () => {
    const none = card(task(), { onEstimateChange: noop });
    expect(none).toContain('for="task-estimate"');
    expect(none).toMatch(/aria-label="Edit estimate"[^>]*><span class="text-muted">none</);
    expect(editButton(none, 'estimate')).not.toContain('disabled=""');
    expect(editButton(card(task()), 'estimate')).toContain('disabled=""');
    expect(editButton(card(task(), { onEstimateChange: noop, pending: true }), 'estimate')).toContain('disabled=""');
    const html = card(task({ estimate: 'L', actualMinutes: 220, actualSource: 'activity' }), {
      onEstimateChange: noop,
    });
    expect(html).toMatch(/aria-label="Edit estimate"[^>]*>.*?est L · 3h40</);
  });

  it('renders the Actual time row with its source', () => {
    expect(card(task())).not.toContain('Actual time');
    const html = card(task({ estimate: 'S', actualMinutes: 45, actualSource: 'activity' }));
    expect(html).toContain('Actual time');
    expect(html).toMatch(/data-testid="task-actual"[^>]*><span class="font-mono text-\[12px\]">45m</);
    expect(html.split('est S · 45m')).toHaveLength(2); // Estimate row only
    expect(html).toContain('in progress');
    const effort = card(task({ estimate: 90, actualMinutes: 12, actualSource: 'effort' }));
    expect(effort).toContain('1h30');
    expect(effort).toContain('measured effort');
    expect(card(task({ actualMinutes: 130, actualSource: 'activity' }))).toContain('2h10');
  });

  it('shows a cost chip from effort.costUsd only when present', () => {
    const eff = { seconds: 60, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, measured: 1, withTokens: 1 };
    expect(card(task())).not.toContain('task-cost');
    expect(card(task({ effort: { ...eff, costUsd: null } as TaskDetail['effort'] }))).not.toContain('task-cost');
    expect(card(task({ effort: { ...eff, costUsd: 0.0421 } as TaskDetail['effort'] }))).toMatch(
      /data-testid="task-cost"[^>]*>\$0\.0421</,
    );
  });

  it('rests Due as the due chip plus the date in muted 12px (or none), editable only with a callback', () => {
    const none = card(task());
    expect(none).toContain('for="task-due"');
    expect(none).toContain('>Due<');
    expect(editButton(none, 'due date')).toContain('id="task-due"');
    expect(editButton(none, 'due date')).toContain('disabled=""');
    expect(none).toMatch(/aria-label="Edit due date"[^>]*><span class="text-muted">none</);
    expect(none).not.toContain('type="date"');
    const past = addDays(localToday(), -2);
    const html = card(task({ dueDate: past }), { onDueDateChange: noop });
    expect(editButton(html, 'due date')).not.toContain('disabled=""');
    expect(html).toContain('2d overdue');
    expect(html).toMatch(/2d overdue<\/span>.*?text-\[12px\] text-muted">[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/span>/);
    expect(editButton(card(task({ dueDate: past }), { onDueDateChange: noop, pending: true }), 'due date')).toContain(
      'disabled=""',
    );
  });

  it('renders the updated time in 12px muted text', () => {
    expect(card(task())).toMatch(/<time[^>]*class="text-\[12px\] text-muted"[^>]*>4m ago</);
  });

  it('renders the Blocked by row and offers Add dependency only with candidates', () => {
    const t = task({
      blockedBy: ['a', 'b'],
      blockedByTasks: [
        { id: 'a', title: 'GitHub status endpoint', status: 'done' },
        { id: 'b', title: 'Label cache', status: 'in_progress' },
      ],
      blocks: [{ id: 'c', title: 'Import templates from a repo file', status: 'todo' }],
    });
    const html = card(t, { dependencyCandidates: [{ id: 'd', title: 'Other', status: 'todo' }] });
    expect(html).toContain('>Blocked by<');
    expect(html).toContain('href="/projects/p1/tasks/a"');
    expect(html).toContain('Remove dependency Label cache');
    // "Add dependency" is a link-styled Select (combobox) showing its placeholder.
    const addDep = html.match(/<button[^>]*aria-label="Add dependency"[^>]*>/)?.[0] ?? '';
    expect(addDep).toContain('role="combobox"');
    expect(addDep).toContain('data-placeholder=""');
    expect(html).toContain('Blocks');
    expect(html).toContain('Import templates from a repo file');
    expect(card(task())).not.toContain('Add dependency');
    expect(card(task())).not.toContain('Blocks<');
  });

  it('shows the Milestone row only when the project has milestones (or the task keeps one); rests as the flag chip', () => {
    expect(card(task())).not.toContain('task-milestone');
    const milestones = [
      { id: 'm1', projectId: 'p1', name: 'v1.0', dueDate: null, createdAt: '', updatedAt: '' } as never,
    ];
    const withList = card(task(), { milestones });
    expect(editButton(withList, 'milestone')).toContain('id="task-milestone"');
    expect(withList).toMatch(/aria-label="Edit milestone"[^>]*><span class="text-muted">none</);
    const set = card(task({ milestoneId: 'm1' }), { milestones });
    expect(set).toContain('data-tip="Milestone: v1.0"');
    expect(set).toMatch(/aria-label="Edit milestone"[^>]*>.*?<svg.*?v1\.0</);
    expect(card(task({ milestoneId: 'gone' }))).toContain('data-tip="Milestone: Unknown milestone"');
    expect(editButton(card(task(), { milestones, pending: true }), 'milestone')).toContain('disabled=""');
  });

  const sprint = (id: string, name: string, state: 'planned' | 'active' | 'completed') =>
    ({
      id,
      projectId: 'p1',
      name,
      goal: null,
      startDate: '2026-10-01',
      endDate: '2026-10-14',
      state,
      stats: {},
    }) as never;

  it('shows the Sprint row only with onSprintChange and sprints (or a sprint on the task); rests as a meta chip or Backlog', () => {
    const sprints = [sprint('s1', 'Sprint 1', 'active'), sprint('s0', 'Sprint 0', 'completed')];
    expect(card(task())).not.toContain('task-sprint');
    expect(card(task(), { sprints })).not.toContain('task-sprint');
    const withList = card(task(), { sprints, onSprintChange: noop });
    expect(editButton(withList, 'sprint')).toContain('id="task-sprint"');
    expect(withList).toMatch(/aria-label="Edit sprint"[^>]*><span class="text-muted">Backlog</);
    expect(card(task({ sprintId: 's1' }), { sprints, onSprintChange: noop })).toMatch(
      /aria-label="Edit sprint"[^>]*><span class="[^"]*rounded-full[^"]*">Sprint 1</,
    );
    expect(card(task({ sprintId: 's0' }), { sprints, onSprintChange: noop })).toContain('>Sprint 0<');
    expect(card(task({ sprintId: 'gone' }), { onSprintChange: noop })).toContain('>Unknown sprint<');
    expect(editButton(card(task(), { sprints, onSprintChange: noop, pending: true }), 'sprint')).toContain(
      'disabled=""',
    );
  });

  it('shows the Labels row only when the project has labels or the task carries some; rests as label chips', () => {
    expect(card(task())).not.toContain('task-labels');
    const labels = [{ id: 'l1', projectId: 'p1', name: 'bug', color: 'red' as const, createdAt: '', updatedAt: '' }];
    const empty = card(task(), { labels });
    expect(empty).toContain('for="task-labels"');
    expect(editButton(empty, 'labels')).toContain('id="task-labels"');
    expect(empty).toMatch(/aria-label="Edit labels"[^>]*><span class="text-muted">none</);
    const tagged = card(task({ labels: [{ id: 'l1', name: 'bug', color: 'red' }] }), { labels });
    expect(tagged).toMatch(/aria-label="Edit labels"[^>]*>.*?aria-label="Label: bug"/);
    // A label the project no longer lists still shows (the task carries it).
    expect(card(task({ labels: [{ id: 'l9', name: 'old', color: 'teal' }] }))).toContain('aria-label="Label: old"');
    expect(editButton(card(task(), { labels, pending: true }), 'labels')).toContain('disabled=""');
  });

  it('renders the GitHub row from the slot', () => {
    expect(card(task(), { github: <span>owner/repo#138</span> })).toContain('owner/repo#138');
    expect(card(task())).not.toContain('GitHub issue');
  });

  it('renders the Related row', () => {
    const html = card(
      task({
        relations: [
          { id: 'r1', title: 'Twin', status: 'todo', relation: 'relates', createdAt: '2026-10-08T00:00:00.000Z' },
        ],
      }),
    );
    expect(html).toContain('Related');
    expect(html).toContain('Twin');
    expect(card(task())).toContain('Related');
  });

  it('renders the Parent row: parent link with remove, or none, plus Set parent', () => {
    const none = card(task({ ancestors: [] }), {
      onParentChange: noop,
      parentCandidates: [{ id: 'x', title: 'Other', status: 'todo' }],
    });
    expect(none).toContain('>Parent<');
    expect(none).toContain('aria-label="Set parent"');
    const withParent = card(task({ ancestors: [{ id: 'root', title: 'Big epic', status: 'in_progress' }] }), {
      onParentChange: noop,
    });
    expect(withParent).toContain('Big epic');
    expect(withParent).toContain('Remove parent Big epic');
    expect(card(task())).not.toContain('>Parent<');
  });

  it('parentCandidates excludes the task, its descendants and the current parent', () => {
    const all = [
      { id: 'a', title: 'A', status: 'todo' as const, parentId: null },
      { id: 'me', title: 'Me', status: 'todo' as const, parentId: 'a' },
      { id: 'kid', title: 'Kid', status: 'todo' as const, parentId: 'me' },
      { id: 'grandkid', title: 'Grandkid', status: 'todo' as const, parentId: 'kid' },
      { id: 'other', title: 'Other', status: 'todo' as const, parentId: null },
    ];
    expect(parentCandidates('me', 'a', all).map((t) => t.id)).toEqual(['other']);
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
const reqField: CustomField = {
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

describe('PropertyCard custom fields', () => {
  it('renders one editor row per live field after Labels, with a required marker', () => {
    const archived = { ...dueField, id: 'f9', name: 'Gone', archivedAt: fts };
    const html = card(task({ fields: { f1: 'o2' } }), {
      fields: [reqField, archived, sevField],
      onFieldChange: noop,
    });
    expect(html).toContain('for="task-field-f1"');
    expect(html).toContain('>Severity<');
    expect(html).toContain('high');
    expect(html).toContain('for="task-field-f4"');
    expect(html).toContain('aria-label="required"');
    expect(html).not.toContain('Gone');
    expect(html.indexOf('Severity')).toBeLessThan(html.indexOf('Points'));
  });

  it('renders no field rows without definitions, and disables the editors without a change handler', () => {
    expect(card(task())).not.toContain('task-field-');
    expect(card(task(), { fields: [dueField] })).toMatch(
      /id="task-field-f3"[^>]*disabled=""|disabled=""[^>]*id="task-field-f3"/,
    );
  });
});

describe('PropertyCard chips', () => {
  const sub = (id: string, model: string | null) => ({ id, model, status: 'todo' }) as never;

  it('lists one model chip per model with its subtask count before the GitHub issue row, nothing without models', () => {
    const html = card(task({ subtasks: [sub('a', 'opus'), sub('b', 'opus'), sub('c', 'sonnet'), sub('d', null)] }), {
      github: <span>owner/repo#138</span>,
    });
    expect(html).toContain('data-testid="task-models"');
    expect(html).toContain('opus ×2');
    expect(html).toContain('sonnet ×1');
    expect(html).not.toContain('haiku ×');
    expect(html.indexOf('>Models<')).toBeGreaterThan(html.indexOf('>Related<'));
    expect(html.indexOf('>Models<')).toBeLessThan(html.indexOf('>GitHub issue<'));
    expect(card(task({ subtasks: [sub('a', null)] }))).not.toContain('>Models<');
    expect(card(task())).not.toContain('task-models');
  });

  it('follows the due chip with the date in muted text', () => {
    const due = addDays(localToday(), -3);
    const html = card(task({ dueDate: due }));
    expect(html).toContain('3d overdue');
    expect(html).toMatch(/text-muted[^>]*>[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/span>/);
  });

  it('shows the date once when the chip already says it (`Due Oct 20`), and alone on a done task', () => {
    const later = card(task({ dueDate: addDays(localToday(), 30) }));
    const chip = /Due ([A-Z][a-z]{2} \d{1,2}(, \d{4})?)<\/span>/.exec(later);
    expect(chip).not.toBeNull();
    expect(later.split(chip?.[1] ?? '').length - 1).toBe(1);
    expect(later).not.toContain('ml-1 text-[12px] text-muted">');
    const done = card(task({ status: 'done', dueDate: addDays(localToday(), 30) }));
    expect(done).not.toContain('>Due ');
    expect(done).toMatch(/ml-1 text-\[12px\] text-muted">[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/span>/);
  });
});
