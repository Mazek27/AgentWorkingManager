import { addDays, type Agent, type CustomField, type TaskDetail } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { localToday } from '@/lib/tasks/dueDate';
import { PropertyCard } from './PropertyCard';
import { parentCandidates } from './ParentValue';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');


const agent: Agent = {
  id: 'ag1',
  projectId: 'p1',
  name: 'worktree-ui',
  sessionLabel: null,
  role: null,
  registeredAt: '2026-10-08T11:00:00.000Z',
  lastSeenAt: '2026-10-08T11:59:50.000Z',
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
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
    activity: [],
    blockedByTasks: [],
    blocks: [],
    relations: [],
    questions: [],
    ...over,
  } as TaskDetail;
}


const noop = () => {};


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

  it('renders the Priority row with the task priority (disabled while pending)', () => {
    const html = card(task({ priority: 'p0' }));
    expect(html).toContain('for="task-priority"');
    expect(html).toMatch(/role="combobox"[^>]*id="task-priority"|id="task-priority"[^>]*role="combobox"/);
    expect(html).toContain('P0 Urgent');
    expect(card(task(), { pending: true })).toMatch(/id="task-priority"[^>]*disabled=""|disabled=""[^>]*id="task-priority"/);
  });

  it('renders the Due date row: date input (disabled without a callback), Clear and the chip while set', () => {
    const none = card(task());
    expect(none).toContain('for="task-due"');
    expect(none).toMatch(/id="task-due"[^>]*disabled=""|disabled=""[^>]*id="task-due"/);
    expect(none).not.toContain('Clear due date');
    const past = addDays(localToday(), -2);
    const html = card(task({ dueDate: past }), { onDueDateChange: noop });
    expect(html).toContain(`value="${past}"`);
    expect(html).not.toMatch(/id="task-due"[^>]*disabled=""/);
    expect(html).toContain('Clear due date');
    expect(html).toContain('2d overdue');
  });

  it('renders the Estimate select and the Actual time row with its source', () => {
    const none = card(task(), { onEstimateChange: noop });
    expect(none).toContain('for="task-estimate"');
    expect(none).toMatch(/<span style="pointer-events:none">None<\/span>/);
    expect(none).not.toContain('Actual time');

    const html = card(task({ estimate: 'S', actualMinutes: 45, actualSource: 'activity' }), { onEstimateChange: noop });
    expect(html).toMatch(/<span style="pointer-events:none">S ~30m<\/span>/);
    expect(html).toContain('Actual time');
    expect(html).toContain('est S · 45m');
    expect(html).toContain('in progress');

    const effort = card(task({ estimate: 90, actualMinutes: 12, actualSource: 'effort' }), { onEstimateChange: noop });
    expect(effort).toContain('1h30');
    expect(effort).toContain('measured effort');
    expect(card(task({ actualMinutes: 130, actualSource: 'activity' }))).toContain('2h10');
  });

  it('renders the status select in the status colour and the updated time', () => {
    const html = card(task());
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*class="[^"]*font-semibold text-accent-text"[^>]*id="task-status"/);
    expect(html).toContain('>In progress<');
    expect(html).toContain('4m ago');
    expect(card(task({ status: 'done' }))).toContain('text-green-text');
  });

  it('lists prerequisites with a check for done ones and offers Add dependency only with candidates', () => {
    const t = task({
      blockedBy: ['a', 'b'],
      blockedByTasks: [
        { id: 'a', title: 'GitHub status endpoint', status: 'done' },
        { id: 'b', title: 'Label cache', status: 'in_progress' },
      ],
      blocks: [{ id: 'c', title: 'Import templates from a repo file', status: 'todo' }],
    });
    const html = card(t, { dependencyCandidates: [{ id: 'd', title: 'Other', status: 'todo' }] });
    expect(html).toContain('✓');
    expect(html).toContain('href="/projects/p1/tasks/a"');
    expect(html).toContain('Remove dependency Label cache');
    expect(html).toContain('Add dependency');
    // "Add dependency" is a link-styled Select (combobox) showing its placeholder.
    const addDep = html.match(/<button[^>]*aria-label="Add dependency"[^>]*>/)?.[0] ?? '';
    expect(addDep).toContain('role="combobox"');
    expect(addDep).toContain('data-placeholder=""');
    expect(html).toContain('Blocks');
    expect(html).toContain('Import templates from a repo file');
    expect(card(task())).not.toContain('Add dependency');
    expect(card(task())).not.toContain('Blocks<');
  });

  it('shows the milestone select only when the project has milestones (or the task keeps an unknown one)', () => {
    expect(card(task())).not.toContain('task-milestone');
    const milestones = [{ id: 'm1', projectId: 'p1', name: 'v1.0', dueDate: null, createdAt: '', updatedAt: '' } as never];
    const withList = card(task(), { milestones });
    expect(withList).toMatch(/<button[^>]*role="combobox"[^>]*id="task-milestone"/);
    // The Select trigger shows the selected option's label (the options are portalled, not in static markup).
    expect(withList).toMatch(/id="task-milestone">.*?<span class="col-start-1 row-start-1 min-w-0 truncate"><span[^>]*>None</);
    expect(card(task({ milestoneId: 'm1' }), { milestones })).toContain('v1.0');
    expect(card(task({ milestoneId: 'gone' }))).toContain('Unknown milestone');
  });

const sprint = (id: string, name: string, state: 'planned' | 'active' | 'completed') =>
  ({ id, projectId: 'p1', name, goal: null, startDate: '2026-10-01', endDate: '2026-10-14', state, stats: {} }) as never;

  it('shows the Sprint row only with onSprintChange and sprints (or a sprint on the task); completed sprints are not choosable', () => {
    const sprints = [sprint('s1', 'Sprint 1', 'active'), sprint('s0', 'Sprint 0', 'completed')];
    expect(card(task())).not.toContain('task-sprint');
    expect(card(task(), { sprints })).not.toContain('task-sprint');
    const withList = card(task(), { sprints, onSprintChange: noop });
    expect(withList).toMatch(/<button[^>]*role="combobox"[^>]*id="task-sprint"/);
    expect(withList).toContain('Backlog (no sprint)');
    expect(card(task({ sprintId: 's1' }), { sprints, onSprintChange: noop })).toContain('Sprint 1 (active)');
    expect(card(task({ sprintId: 's0' }), { sprints, onSprintChange: noop })).toContain('Sprint 0 (completed)');
    expect(card(task({ sprintId: 'gone' }), { onSprintChange: noop })).toContain('Unknown sprint');
  });

  it('shows the Labels row (chips + multi-select) only when the project has labels or the task carries some', () => {
    expect(card(task())).not.toContain('task-labels');
    const labels = [{ id: 'l1', projectId: 'p1', name: 'bug', color: 'red' as const, createdAt: '', updatedAt: '' }];
    const empty = card(task(), { labels });
    expect(empty).toContain('for="task-labels"');
    expect(empty).toMatch(/id="task-labels"[^>]*>.*Add labels/);
    const tagged = card(task({ labels: [{ id: 'l1', name: 'bug', color: 'red' }] }), { labels });
    expect(tagged).toContain('aria-label="Label: bug"');
    expect(tagged).toMatch(/id="task-labels"[^>]*>.*Edit labels/);
    // A label the project no longer lists still shows (the task carries it).
    expect(card(task({ labels: [{ id: 'l9', name: 'old', color: 'teal' }] }))).toContain('aria-label="Label: old"');
    expect(card(task(), { labels, pending: true })).toMatch(/id="task-labels"[^>]*disabled=""|disabled=""[^>]*id="task-labels"/);
  });

  it('renders the GitHub row from the slot', () => {
    expect(card(task(), { github: <span>owner/repo#138</span> })).toContain('owner/repo#138');
    expect(card(task())).not.toContain('GitHub issue');
  });

  it('renders the Related row', () => {
    const html = card(task({ relations: [{ id: 'r1', title: 'Twin', status: 'todo', relation: 'relates', createdAt: '2026-10-08T00:00:00.000Z' }] }));
    expect(html).toContain('Related');
    expect(html).toContain('Twin');
    expect(card(task())).toContain('Related');
  });

  it('renders the Parent row: parent link with remove, or none, plus Set parent', () => {
    const none = card(task({ ancestors: [] }), { onParentChange: noop, parentCandidates: [{ id: 'x', title: 'Other', status: 'todo' }] });
    expect(none).toContain('>Parent<');
    expect(none).toContain('aria-label="Set parent"');
    const withParent = card(task({ ancestors: [{ id: 'root', title: 'Big epic', status: 'in_progress' }] }), { onParentChange: noop });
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
const dueField: CustomField = { ...fbase, id: 'f3', name: 'Due', type: 'text', position: 2, onCard: false, inList: true, options: [] };
const reqField: CustomField = { ...fbase, id: 'f4', name: 'Points', type: 'number', position: 3, required: true, onCard: false, inList: false, options: [] };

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
    expect(card(task(), { fields: [dueField] })).toMatch(/id="task-field-f3"[^>]*disabled=""|disabled=""[^>]*id="task-field-f3"/);
  });
});

describe('PropertyCard chips', () => {
  const sub = (id: string, model: string | null) => ({ id, model, status: 'todo' }) as never;

  it('lists one model chip per model with its subtask count, nothing without models', () => {
    const html = card(task({ subtasks: [sub('a', 'opus'), sub('b', 'opus'), sub('c', 'sonnet'), sub('d', null)] }));
    expect(html).toContain('data-testid="task-models"');
    expect(html).toContain('opus ×2');
    expect(html).toContain('sonnet ×1');
    expect(html).not.toContain('haiku ×');
    expect(card(task({ subtasks: [sub('a', null)] }))).not.toContain('task-models');
    expect(card(task())).not.toContain('task-models');
  });

  it('follows the due chip with the date in muted text', () => {
    const due = addDays(localToday(), -3);
    const html = card(task({ dueDate: due }));
    expect(html).toContain('3d overdue');
    expect(html).toMatch(/text-muted[^>]*>[A-Z][a-z]{2} \d{1,2}(, \d{4})?<\/span>/);
  });
});
