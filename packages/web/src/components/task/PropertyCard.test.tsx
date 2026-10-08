import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { Agent, TaskDetail } from '@awm/shared';
import { FooterActions, archiveAction } from './FooterActions';
import { PropertyCard } from './PropertyCard';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

const agent: Agent = {
  id: 'ag1',
  projectId: 'p1',
  name: 'worktree-ui',
  sessionLabel: null,
  registeredAt: '2026-10-08T11:00:00.000Z',
  lastSeenAt: '2026-10-08T11:59:50.000Z',
  staleAt: null,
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
    archivedAt: null,
    externalRef: null,
    deletedAt: null,
    milestoneId: null,
    subtaskCounts: { total: 4, todo: 2, in_progress: 1, done: 1, blocked: 0 },
    assignedAgent: null,
    blockedBy: [],
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    summary: null,
    files: [],
    commits: [],
    subtasks: [],
    activity: [],
    blockedByTasks: [],
    blocks: [],
    questions: [],
    ...over,
  } as TaskDetail;
}

const noop = () => {};

function card(t: TaskDetail, extra: Partial<Parameters<typeof PropertyCard>[0]> = {}) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <PropertyCard
        task={t}
        now={NOW}
        milestones={[]}
        dependencyCandidates={[]}
        onStatusChange={noop}
        onUnassign={noop}
        onAddDependency={noop}
        onRemoveDependency={noop}
        onMilestoneChange={noop}
        {...extra}
      />
    </MemoryRouter>,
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

  it('renders the status select in the status colour and the updated time', () => {
    const html = card(task());
    expect(html).toContain('id="task-status"');
    expect(html).toContain('text-accent-text');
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
    expect(html).toContain('Blocks');
    expect(html).toContain('Import templates from a repo file');
    expect(card(task())).not.toContain('Add dependency');
    expect(card(task())).not.toContain('Blocks<');
  });

  it('shows the milestone select only when the project has milestones (or the task keeps an unknown one)', () => {
    expect(card(task())).not.toContain('task-milestone');
    const withList = card(task(), { milestones: [{ id: 'm1', projectId: 'p1', name: 'v1.0', dueDate: null, createdAt: '', updatedAt: '' } as never] });
    expect(withList).toContain('task-milestone');
    expect(withList).toContain('v1.0');
    expect(card(task({ milestoneId: 'gone' }))).toContain('Unknown milestone');
  });

  it('renders the GitHub row from the slot', () => {
    expect(card(task(), { github: <span>owner/repo#138</span> })).toContain('owner/repo#138');
    expect(card(task())).not.toContain('GitHub issue');
  });
});

describe('FooterActions', () => {
  const footer = (t: TaskDetail) =>
    renderToStaticMarkup(<FooterActions task={t} onArchiveToggle={noop} onTrash={noop} />);
  const archiveButton = (html: string) => [...html.matchAll(/<button[^>]*>[^<]*archive[^<]*<\/button>/gi)].map((m) => m[0])[0] ?? '';

  it('disables Archive unless the task is done', () => {
    expect(archiveAction({ status: 'todo', archivedAt: null }).enabled).toBe(false);
    expect(archiveAction({ status: 'done', archivedAt: null })).toMatchObject({ label: 'Archive', enabled: true });
    expect(archiveAction({ status: 'done', archivedAt: '2026-10-08T00:00:00.000Z' })).toMatchObject({ label: 'Unarchive', enabled: true });

    const open = archiveButton(footer(task({ status: 'in_progress' })));
    expect(open).toContain('disabled=""');
    expect(open).toContain('Archive (done tasks only)');
    const done = archiveButton(footer(task({ status: 'done' })));
    expect(done).not.toContain('disabled=""');
    expect(done).toContain('>Archive<');
    expect(archiveButton(footer(task({ status: 'done', archivedAt: '2026-10-08T00:00:00.000Z' })))).toContain('Unarchive');
  });

  it('has a danger-outline Move to trash button', () => {
    const html = footer(task());
    expect(html).toContain('Move to trash');
    expect(html).toContain('border-red-button');
  });
});
