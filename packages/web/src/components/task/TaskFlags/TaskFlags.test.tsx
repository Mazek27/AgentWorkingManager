import type { TaskDetail } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TaskFlags } from './TaskFlags';

const NOW = Date.parse('2026-10-08T12:00:00.000Z');

function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 't1',
    projectId: 'p1',
    status: 'todo',
    isReady: true,
    orphaned: false,
    openQuestions: 0,
    labels: [],
    archivedAt: null,
    summary: null,
    dodCheck: null,
    gateCheck: null,
    assignedAgent: null,
    subtasks: [],
    ...over,
  } as TaskDetail;
}

describe('TaskFlags', () => {
  it('shows no chip for a plain open task', () => {
    // The orphaned / needs-input slots are always present (they render nothing here), so the row itself stays.
    expect(renderStatic(<TaskFlags task={task()} now={NOW} />)).toBe('<div class="flex flex-wrap items-center gap-2"></div>');
  });

  it('explains the dependency state', () => {
    const waiting = renderStatic(<TaskFlags task={task({ isReady: false })} now={NOW} />);
    expect(waiting).toContain('>waiting on dependencies<');
    expect(waiting).toContain('data-tip="Agents cannot start this task until every task it is blocked by is done; you can."');
    expect(renderStatic(<TaskFlags task={task({ isReady: false, status: 'in_progress' })} now={NOW} />)).toContain('>started early<');
  });

  it('flags archived and done-without-handoff tasks', () => {
    const html = renderStatic(
      <TaskFlags task={task({ status: 'done', archivedAt: '2026-10-08T11:00:00.000Z', subtasks: [{ status: 'todo' }] as never })} now={NOW} />,
    );
    expect(html).toContain('Archived <time dateTime="2026-10-08T11:00:00.000Z">1h ago</time>');
    expect(html).toContain('>done with open subtasks<');
    expect(html).toContain('>no handoff<');
    expect(html).toContain('data-tip="The task was finished without a handoff summary (changed / files / remaining)"');
  });
});
