import type { Agent } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { TaskEditForm } from './TaskEditForm';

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
  subtaskCounts: { total: 2, todo: 0, in_progress: 1, done: 1, blocked: 0 },
  assignedAgent: agent,
  blockedBy: ['a'],
  isReady: true,
  orphaned: false,
  openQuestions: 1,
  labels: [],
  summary: null,
  files: ['packages/web/src/components/GithubImportModal.tsx'],
  commits: ['a41c9e2a41c9e2'],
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

describe('TaskEditForm (static)', () => {
  it('renders a title input, a description textarea and Save / Cancel', () => {
    const html = renderStatic(<TaskEditForm task={task} onClose={() => {}} />);
    expect(html).toContain('<form aria-label="Edit task"');
    expect(html).toMatch(/<input[^>]*id="task-edit-title"[^>]*value="GitHub import: map labels to templates"/);
    expect(html).toContain('<textarea');
    expect(html).toContain('When importing issues, pick a task template from the issue labels.');
    expect(html).toContain('>Save<');
    expect(html).toContain('>Cancel<');
    expect(html).not.toContain('Ctrl+Enter');
    expect(html).not.toContain('role="alert"');
    // Labels above the fields; the title is bold (the text-lg override never applied, see WCR-5 notes).
    expect(html).toContain(
      '<label class="mb-1 block text-xs font-medium text-muted" for="task-edit-title">Title</label>',
    );
    expect(html).toMatch(/<input class="[^"]*text-sm[^"]*font-semibold" id="task-edit-title"/);
  });

  it('disables Save for a blank title', () => {
    const html = renderStatic(<TaskEditForm task={{ ...task, title: '   ' } as TaskDetail} onClose={() => {}} />);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).toContain('aria-invalid="true"');
  });
});
