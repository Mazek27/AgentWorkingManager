import { DndContext } from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { describe, expect, it } from 'vitest';
import type { WorkerCurrentRun } from '@awm/shared';
import { renderStatic } from '@/test/renderStatic';
import { KanbanItem } from './KanbanItem';

const run: WorkerCurrentRun = {
  id: 'r1',
  agentId: 'a1',
  projectId: 'p1',
  taskId: 't1',
  attempt: 1,
  phase: 'gates',
  phaseAt: new Date().toISOString(),
  lastOutputAt: null,
  branch: null,
  worktree: null,
  sessionId: null,
  prUrl: null,
  outcome: null,
  exitCode: null,
  taskKey: null,
  error: null,
  escalated: false,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  taskTitle: 'T',
};

const render = (workerRun?: WorkerCurrentRun) =>
  renderStatic(
    <DndContext>
      <SortableContext items={['t1']}>
        <KanbanItem id="t1" disabled={false} onKeyMove={() => {}} workerRun={workerRun}>
          <p>card</p>
        </KanbanItem>
      </SortableContext>
    </DndContext>,
  );

describe('KanbanItem', () => {
  it('renders the card without a chip when no worker runs on it', () => {
    const html = render();
    expect(html).toContain('data-task-id="t1"');
    expect(html).not.toContain('data-worker-run');
  });
  it('shows the worker phase chip under the card', () => {
    const html = render(run);
    expect(html).toContain('data-worker-run="r1"');
    expect(html).toContain('data-phase="gates"');
  });
});
