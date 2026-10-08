import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AgentMetrics, TaskMetrics } from '@awm/shared';
import { AgentsCard, doneText } from './AgentsCard';
import { TaskStatusRow, barTitle } from './TaskStatusRow';

const H = 3_600_000;
const task: TaskMetrics = {
  id: 't1',
  title: 'SSE reconnect drops events after sleep',
  status: 'blocked',
  deleted: false,
  archived: false,
  statusMs: { todo: 5 * H, in_progress: 15 * H, blocked: 30 * H, done: 0 },
  lastActivityAt: '2026-01-15T12:00:00.000Z',
};

describe('TaskStatusRow', () => {
  it('links the task, scales the bar to the longest task and shows the total', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <TaskStatusRow projectId="p1" task={task} maxMs={100 * H} expanded={false} onToggle={() => {}} detail={undefined} />
        </ul>
      </MemoryRouter>,
    );
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('width:max(6px, 50%)');
    expect(html).toContain('2d 02h');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-status="blocked"');
    expect(barTitle(task.statusMs)).toBe('To do: 5h 00m · In progress: 15h 00m · Blocked: 1d 06h');
  });

  it('lists subtasks when expanded and strikes deleted tasks', () => {
    const detail: TaskMetrics = {
      ...task,
      subtasks: [{ id: 's1', title: 'Reconnect with backoff', status: 'done', deleted: false, statusMs: { todo: H, in_progress: H, blocked: 0, done: 0 } }],
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <ul>
          <TaskStatusRow projectId="p1" task={{ ...task, deleted: true }} maxMs={50 * H} expanded onToggle={() => {}} detail={detail} />
        </ul>
      </MemoryRouter>,
    );
    expect(html).not.toContain('href=');
    expect(html).toContain('line-through');
    expect(html).toContain('deleted</span>');
    expect(html).toContain('Reconnect with backoff');
    expect(html).toContain('width:max(6px, 4%)');
  });
});

describe('AgentsCard', () => {
  const agent = (over: Partial<AgentMetrics>): AgentMetrics => ({
    agentId: 'a1',
    name: 'main',
    sessions: 38,
    totalSessionMs: 41 * H + 10 * 60_000,
    longestSessionMs: 3 * H + 2 * 60_000,
    tasksCompleted: 9,
    subtasksCompleted: 40,
    lastActiveAt: '2026-01-15T12:00:00.000Z',
    ...over,
  });

  it('renders one row per actor with the done counts', () => {
    const html = renderToStaticMarkup(
      <AgentsCard agents={[agent({}), agent({ agentId: null, name: 'You (UI)', tasksCompleted: 0, subtasksCompleted: 0 })]} now={Date.parse('2026-01-15T12:30:00.000Z')} />,
    );
    expect(html).toContain('<th class="py-2 px-2 text-left font-semibold border-b border-line pl-0">Agent</th>');
    expect(html).toContain('1d 17h');
    expect(html).toContain('3h 02m');
    expect(html).toContain('9<span class="text-muted"> / 40</span>');
    expect(html).toContain('Last active 30m ago');
    expect(html).toContain('You (UI)');
    expect(html).not.toContain('Last active column');
    expect(doneText({ tasksCompleted: 0, subtasksCompleted: 0 })).toEqual({ tasks: '0', subtasks: null });
    expect(doneText({ tasksCompleted: 0, subtasksCompleted: 3 })).toEqual({ tasks: '0', subtasks: '/ 3' });
  });

  it('has an empty state', () => {
    const html = renderToStaticMarkup(<AgentsCard agents={[]} now={0} />);
    expect(html).toContain('No agent sessions in this window.');
    expect(html).not.toContain('<table');
  });
});
