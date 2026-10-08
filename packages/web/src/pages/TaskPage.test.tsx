import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { Agent, Project, TaskDetail } from '@awm/shared';
import { keys } from '../api/keys';
import { TaskEditForm } from '../components/task/TaskEditForm';
import { buildTaskEditPatch, canSaveDraft, normalizeDraft } from '../lib/taskEdit';
import { TaskPage } from './TaskPage';

const agent: Agent = {
  id: 'ag1',
  projectId: 'p1',
  name: 'worktree-ui',
  sessionLabel: null,
  registeredAt: '2026-10-08T11:00:00.000Z',
  lastSeenAt: new Date().toISOString(),
  staleAt: null,
};

const project = {
  id: 'p1',
  name: 'AgentWorkingManager',
  rootPath: 'C:/code/AgentWorkingManager',
  repoUrl: 'https://github.com/owner/AgentWorkingManager',
  githubRepo: null,
  description: null,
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
  archivedAt: null,
  externalRef: 'github:owner/AgentWorkingManager#138',
  deletedAt: null,
  milestoneId: null,
  subtaskCounts: { total: 2, todo: 0, in_progress: 1, done: 1, blocked: 0 },
  assignedAgent: agent,
  blockedBy: ['a'],
  isReady: true,
  orphaned: false,
  openQuestions: 1,
  summary: null,
  files: ['packages/web/src/components/GithubImportModal.tsx'],
  commits: ['a41c9e2a41c9e2'],
  noteEntries: [],
  noteEntriesTotal: 0,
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
  const client = new QueryClient();
  client.setQueryData(keys.task(t.id), t);
  client.setQueryData(keys.taskActivity(t.id, false), { pages: [t.activity], pageParams: [undefined] });
  client.setQueryData(keys.project('p1'), project);
  client.setQueryData(keys.milestones('p1'), []);
  client.setQueryData(keys.tasks('p1'), []);
  client.setQueryData(keys.agentsFor('p1'), [agent]);
  client.setQueryData(keys.noteVersions(t.id), [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }]);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/p1/tasks/${t.id}?focus=question`]}>
        <Routes>
          <Route path="/projects/:projectId/tasks/:taskId" element={<TaskPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('TaskPage (static)', () => {
  it('renders breadcrumb, title, question card, sections, property card, activity and footer', () => {
    const html = render(task);
    // Breadcrumb: project / Board / short mono id with the full id as title.
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toContain('AgentWorkingManager');
    expect(html).toContain('>Board<');
    expect(html).toContain(`title="${task.id}"`);
    expect(html).toContain('>tAbCdEf1<');
    expect(html).toMatch(/<h1[^>]*text-\[26px\]/);
    // Question card.
    expect(html).toContain('worktree-ui is waiting for your answer');
    expect(html).toContain('bg-purple-panel');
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
    // Files and commits table.
    expect(html).toContain('Files and commits');
    expect(html).toContain('>file<');
    expect(html).toContain('>commit<');
    // Notes header links and append row.
    expect(html).toContain('History · 3 versions');
    expect(html).toContain('>Edit<');
    expect(html).toContain('placeholder="Append a note for the agent"');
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
  });

  it('renders title and description read-only with an Edit button at the top', () => {
    const html = render(task);
    expect(html).toContain('title="Edit title and description"');
    expect(html).not.toContain('Click to edit');
    expect(html).not.toContain('aria-label="Task title"');
    expect(html).not.toContain('aria-label="Task description"');
    expect(html).not.toContain('<form aria-label="Edit task"');
    expect(html).toContain('When importing issues, pick a task template from the issue labels.');
    // The button sits in the top row, next to the breadcrumb and before the title.
    expect(html.indexOf('title="Edit title and description"')).toBeGreaterThan(html.indexOf('aria-label="Breadcrumb"'));
    expect(html.indexOf('title="Edit title and description"')).toBeLessThan(html.indexOf('<h1'));
  });

  it('hides the Edit button when the page is read-only (task in the trash)', () => {
    const html = render({ ...task, deletedAt: '2026-10-08T11:00:00.000Z' } as TaskDetail);
    expect(html).not.toContain('title="Edit title and description"');
    expect(html).toContain('<h1');
  });
});

describe('TaskEditForm (static)', () => {
  it('renders a title input, a description textarea and Save / Cancel', () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TaskEditForm task={task} onClose={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toContain('<form aria-label="Edit task"');
    expect(html).toMatch(/<input[^>]*id="task-edit-title"[^>]*value="GitHub import: map labels to templates"/);
    expect(html).toContain('<textarea');
    expect(html).toContain('When importing issues, pick a task template from the issue labels.');
    expect(html).toContain('>Save<');
    expect(html).toContain('>Cancel<');
    expect(html).toContain('Ctrl+Enter to save, Esc to cancel');
    expect(html).not.toContain('role="alert"');
  });

  it('disables Save for a blank title', () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TaskEditForm task={{ ...task, title: '   ' } as TaskDetail} onClose={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).toContain('aria-invalid="true"');
  });
});

describe('task edit helpers', () => {
  const base = { title: 'Title', description: 'Body' };

  it('returns null when nothing changed', () => {
    expect(buildTaskEditPatch(base, { title: 'Title', description: 'Body' })).toBeNull();
    expect(buildTaskEditPatch(base, { title: '  Title  ', description: 'Body\n\n' })).toBeNull();
    expect(buildTaskEditPatch({ title: 'T', description: null }, { title: 'T', description: '' })).toBeNull();
  });

  it('sends only the changed fields', () => {
    expect(buildTaskEditPatch(base, { title: 'New', description: 'Body' })).toEqual({ title: 'New' });
    expect(buildTaskEditPatch(base, { title: 'Title', description: 'Other' })).toEqual({ description: 'Other' });
    expect(buildTaskEditPatch(base, { title: 'New', description: 'Other' })).toEqual({ title: 'New', description: 'Other' });
  });

  it('clears the description with null and trims the title', () => {
    expect(buildTaskEditPatch(base, { title: ' Title ', description: '  \n' })).toEqual({ description: null });
    expect(buildTaskEditPatch({ title: 'T', description: null }, { title: ' New ', description: 'x' })).toEqual({
      title: 'New',
      description: 'x',
    });
  });

  it('refuses a blank title', () => {
    expect(canSaveDraft({ title: '  ', description: 'x' })).toBe(false);
    expect(canSaveDraft({ title: 'a', description: '' })).toBe(true);
    expect(buildTaskEditPatch(base, { title: '   ', description: 'Other' })).toBeNull();
  });

  it('normalizes the draft', () => {
    expect(normalizeDraft({ title: ' a ', description: '  x \n\n' })).toEqual({ title: 'a', description: '  x' });
  });
});
