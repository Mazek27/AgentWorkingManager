import type { Agent, Project, TaskDetail } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { TaskPage } from './TaskPage';

const agent: Agent = {
  id: 'ag1',
  projectId: 'p1',
  name: 'worktree-ui',
  sessionLabel: null,
  role: null,
  description: null,
  registeredAt: '2026-10-08T11:00:00.000Z',
  lastSeenAt: new Date().toISOString(),
  staleAt: null,
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
  parentAgentId: null,
};

const project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:/code/AgentWorkingManager',
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: null,
  agentCleanup: { enabled: false, idleMinutes: 30, onTaskDone: true },
  definitionOfDone: [{ id: 'd1', text: 'Tests green' }],
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
} as unknown as Project;

const task = {
  id: 'tAbCdEf123456',
  projectId: 'p1',
  title: 'GitHub import: map labels to templates',
  description: 'When importing issues, pick a task template from the issue labels.',
  status: 'in_progress',
  assignedAgentId: agent.id,
  notes: 'Label fetch works with pagination.\n\nOpen point: default for unmapped labels.',
  position: 1,
  createdAt: '2026-10-08T10:00:00.000Z',
  updatedAt: '2026-10-08T11:56:00.000Z',
  dodCheck: null,
  gateCheck: null,
  archivedAt: null,
  externalRef: 'github:owner/AgentWorkingManager#138',
  deletedAt: null,
  milestoneId: null,
  sprintId: null,
  priority: 'p2',
  estimate: null,
  dueDate: null,
  actualMinutes: null,
  actualSource: null,
  subtaskActualMinutes: {},
  subtaskCounts: { total: 2, todo: 0, in_progress: 1, done: 1, blocked: 0 },
  criteria: [],
  criteriaCounts: { total: 0, done: 0 },
  assignedAgent: agent,
  blockedBy: ['a'],
  isReady: true,
  orphaned: false,
  openQuestions: 1,
  prCount: 1,
  prState: null,
  prChecks: null,
  labels: [],
  summary: null,
  files: ['packages/web/src/components/GithubImportModal.tsx'],
  commits: ['a41c9e2a41c9e2'],
  prs: ['https://github.com/owner/AgentWorkingManager/pull/42'],
  prStatuses: [],
  noteEntries: [],
  noteEntriesTotal: 0,
  comments: [],
  commentsTotal: 0,
  documents: [],
  subtasks: [
    {
      id: 's1',
      taskId: 'tAbCdEf123456',
      title: 'Read label list from the GitHub API',
      status: 'done',
      notes: null,
      position: 1,
      createdAt: '2026-10-08T10:00:00.000Z',
      updatedAt: '2026-10-08T10:00:00.000Z',
      files: [],
      commits: ['a41c9e2a41c9e2'],
      deletedAt: null,
    },
    {
      id: 's2',
      taskId: 'tAbCdEf123456',
      title: 'Label to template mapping in the import modal',
      status: 'in_progress',
      notes: null,
      position: 2,
      createdAt: '2026-10-08T10:00:00.000Z',
      updatedAt: '2026-10-08T10:00:00.000Z',
      files: [],
      commits: [],
      deletedAt: null,
    },
  ],
  activity: [
    {
      id: 'ac1',
      projectId: 'p1',
      taskId: 'tAbCdEf123456',
      subtaskId: null,
      agentId: agent.id,
      agentName: agent.name,
      type: 'question.asked',
      payload: { question: 'Should unmapped labels be skipped?' },
      createdAt: '2026-10-08T11:56:00.000Z',
    },
    {
      id: 'ac2',
      projectId: 'p1',
      taskId: 'tAbCdEf123456',
      subtaskId: null,
      agentId: agent.id,
      agentName: agent.name,
      type: 'task.claimed',
      payload: {},
      createdAt: '2026-10-08T11:30:00.000Z',
    },
  ],
  blockedByTasks: [{ id: 'a', title: 'GitHub status endpoint', status: 'done' }],
  blocks: [],
  relations: [],
  questions: [
    {
      id: 'q1',
      projectId: 'p1',
      taskId: 'tAbCdEf123456',
      subtaskId: null,
      askedByAgentId: agent.id,
      askedByName: agent.name,
      question: 'Should unmapped labels be skipped or create a task without a template?',
      options: ['Skip unmapped labels', 'Create the task without a template'],
      status: 'open',
      answer: null,
      answeredByAgentId: null,
      answeredAt: null,
      createdAt: '2026-10-08T11:56:00.000Z',
      updatedAt: '2026-10-08T11:56:00.000Z',
    },
  ],
} as unknown as TaskDetail;

function render(t: TaskDetail) {
  return renderStatic(<TaskPage />, {
    route: `/projects/p1/tasks/${t.id}?focus=question`,
    path: '/projects/:projectId/tasks/:taskId',
    data: [
      [keys.task(t.id), t],
      [keys.taskActivity(t.id, false), { pages: [t.activity], pageParams: [undefined] }],
      [keys.project('p1'), project],
      [keys.milestones('p1'), []],
      [keys.tasks('p1'), []],
      [keys.agentsFor('p1'), [agent]],
      [keys.noteVersions(t.id), [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]],
    ],
  });
}

describe('TaskPage (static)', () => {
  it('renders breadcrumb, title, question card, sections, property card, activity and footer', () => {
    const html = render(task);
    // Breadcrumb: project / Board / short mono id with the full id as tooltip (data-tip).
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toContain('AgentWorkingManager');
    expect(html).toContain('>Board<');
    expect(html).toContain(`data-tip="${task.id}"`);
    expect(html).toContain('>tAbCdEf1<');
    expect(html).toMatch(/<h1[^>]*text-\[26px\]/);
    // Question card.
    expect(html).toContain('worktree-ui</b>');
    expect(html).toContain('>Questions</h2>');
    expect(html).toContain('w-[3px] bg-purple');
    expect(html).toContain('Skip unmapped labels');
    expect(html).toContain('placeholder="Or write your own answer"');
    expect(html).toContain('>Send<');
    expect(html).toContain('>Dismiss<');
    // Subtasks: checkbox rows, in-progress highlight, commit link.
    expect(html).toContain('>Subtasks<');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('bg-accent-row');
    expect(html).toContain('>In progress<');
    expect(html).toContain('href="https://github.com/owner/AgentWorkingManager/commit/a41c9e2a41c9e2"');
    expect(html).toContain('placeholder="Add a subtask"');
    // Files, then Commits / PRs (design order, before Notes), each with a collapsed "Add" disclosure.
    expect(html).toContain('<h2 id="files-heading" class="text-base font-semibold">Files</h2>');
    expect(html).toContain('<h2 id="commits-heading" class="text-base font-semibold">Commits / PRs</h2>');
    expect(html).not.toContain('Files and commits');
    expect(html.indexOf('id="files-heading"')).toBeLessThan(html.indexOf('id="commits-heading"'));
    expect(html.indexOf('id="commits-heading"')).toBeLessThan(html.indexOf('Add a note for the agent'));
    expect(html).not.toContain('>Add files</button>');
    expect(html).not.toContain('>Add commits</button>');
    // Pull requests: rows in the Commits / PRs section, once (not in the Files section or the subtask rows).
    const commitsSection = html.slice(html.indexOf('id="commits-heading"'));
    expect(commitsSection).toContain('PR #42</a>');
    expect(html.split('PR #42</a>')).toHaveLength(2);
    // Notes header links and append row.
    expect(html).toContain('History · 3 versions');
    expect(html).toContain('>Edit<');
    expect(html).toContain('placeholder="Add a note for the agent"');
    // Handoff placeholder with the DoD count.
    expect(html).toContain('Handoff and Definition of Done');
    expect(html).toContain('border-dashed');
    expect(html).toContain('the 1 Definition of Done item it confirmed');
    // Property card and activity.
    expect(html).toContain('id="task-status"');
    expect(html).toContain('>Unassign<');
    expect(html).toContain('GitHub status endpoint');
    expect(html).toContain('owner/AgentWorkingManager#138');
    expect(html).toContain('>Unlink<');
    expect(html).toContain('>Activity<');
    expect(html).toContain('bg-purple');
    expect(html).toContain('asked: &quot;Should unmapped labels be skipped?&quot;');
    // Footer actions.
    expect(html).toContain('Archive (done tasks only)');
    expect(html).toContain('Move to trash');
    expect(html).not.toContain('Back to project');
  });

  it('shows the restore banner and no footer for a task in the trash', () => {
    const html = render({ ...task, deletedAt: '2026-10-08T11:00:00.000Z', questions: [] } as TaskDetail);
    expect(html).toContain('>Restore<');
    expect(html).toContain('<fieldset disabled=""');
    expect(html).not.toContain('Move to trash');
    expect(html).not.toContain('is waiting for your answer');
  });

  it('shows the DoD checklist and handoff state for a done task', () => {
    const html = render({ ...task, status: 'done', questions: [], openQuestions: 0 } as TaskDetail);
    expect(html).toContain('No handoff written.');
    expect(html).toContain('Definition of done');
    expect(html).toContain('Tests green');
    expect(html).toContain('>no handoff<');
    expect(html).toContain('>Archive<');
    const na = render({
      ...task,
      status: 'done',
      questions: [],
      openQuestions: 0,
      dodCheck: {
        checkedAt: '2026-10-08T11:00:00.000Z',
        items: [{ id: 'd1', text: 'Tests green', confirmed: false, notApplicable: 'docs only' }],
      },
    } as TaskDetail);
    expect(na).toContain('n/a: docs only');
    expect(na).toContain('Definition of done 0/0');
  });

  it('renders title and description read-only with an Edit button at the top', () => {
    const html = render(task);
    expect(html).toContain('data-tip="Edit title and description"');
    expect(html).not.toContain('Click to edit');
    expect(html).not.toContain('aria-label="Task title"');
    expect(html).not.toContain('aria-label="Task description"');
    expect(html).not.toContain('<form aria-label="Edit task"');
    expect(html).toContain('When importing issues, pick a task template from the issue labels.');
    // The button sits in the top row, next to the breadcrumb and before the title.
    expect(html.indexOf('data-tip="Edit title and description"')).toBeGreaterThan(
      html.indexOf('aria-label="Breadcrumb"'),
    );
    expect(html.indexOf('data-tip="Edit title and description"')).toBeLessThan(html.indexOf('<h1'));
  });

  it('offers Duplicate next to Edit, not in the trash', () => {
    const html = render(task);
    expect(html).toContain(' Duplicate</button>');
    expect(html).toContain(
      'data-tip="Create a todo copy of this task with its subtasks and acceptance criteria (no notes, links or assignee)"',
    );
    expect(render({ ...task, deletedAt: '2026-10-08T11:00:00.000Z' } as TaskDetail)).not.toContain('Duplicate');
  });

  it('hides the Edit button when the page is read-only (task in the trash)', () => {
    const html = render({ ...task, deletedAt: '2026-10-08T11:00:00.000Z' } as TaskDetail);
    expect(html).not.toContain('data-tip="Edit title and description"');
    expect(html).toContain('<h1');
  });

  it('shows the ancestors in the breadcrumb and the Child tasks section', () => {
    const html = render({
      ...task,
      ancestors: [{ id: 'root1', title: 'Big epic', status: 'in_progress' }],
      children: [],
      childCounts: { total: 0, done: 0 },
    } as unknown as TaskDetail);
    const nav = html.slice(html.indexOf('aria-label="Breadcrumb"'), html.indexOf('</nav>'));
    expect(nav).toContain('Big epic');
    expect(nav).toContain('href="/projects/p1/tasks/root1"');
    expect(html).toContain('>Child tasks<');
  });
});
