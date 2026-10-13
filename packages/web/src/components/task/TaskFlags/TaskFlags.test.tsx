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
    // Waiting = Data family (mono ring); started early = Meta (amber tint, 400).
    expect(waiting).toMatch(/<span class="[^"]*font-mono[^"]*shadow-\[inset[^"]*"[^>]*>waiting on dependencies</);
    const early = renderStatic(<TaskFlags task={task({ isReady: false, status: 'in_progress' })} now={NOW} />);
    expect(early).toMatch(/<span class="[^"]*bg-amber-chip[^"]*"[^>]*>started early</);
    expect(early).not.toContain('font-semibold');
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

  it('orders the chips Alert, Data, Meta', () => {
    const html = renderStatic(
      <TaskFlags
        task={task({
          status: 'done',
          openQuestions: 1,
          orphaned: true,
          archivedAt: '2026-10-08T11:00:00.000Z',
          dodCheck: { checkedAt: '2026-10-08T11:00:00.000Z', items: [{ id: 'd1', text: 'Tests', confirmed: false }] },
          subtasks: [{ status: 'todo' }] as never,
        })}
        now={NOW}
      />,
    );
    const order = ['needs input', '>orphaned<', 'DoD 0/1', 'done with open subtasks', 'no handoff', 'Archived'].map((n) => {
      const i = html.indexOf(n);
      expect(i, n).toBeGreaterThan(-1);
      return i;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
