import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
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
    // Only the status chip: the orphaned / needs-input slots render nothing here.
    const html = renderStatic(<TaskFlags task={task()} now={NOW} />);
    expect(html).toContain('>To do</span>');
    expect(html.match(/<span /g)?.length).toBeLessThanOrEqual(3);
  });

  it('explains the dependency state', () => {
    const waiting = renderStatic(<TaskFlags task={task({ isReady: false })} now={NOW} />);
    expect(waiting).toContain('>waiting on dependencies<');
    expect(waiting).toContain(
      'data-tip="Agents cannot start this task until every task it is blocked by is done; you can."',
    );
    // Waiting = Data family (mono ring); started early = Alert (amber tint, 600, arrow icon).
    expect(waiting).toMatch(/<span class="[^"]*font-mono[^"]*shadow-\[inset[^"]*"[^>]*>waiting on dependencies</);
    const early = renderStatic(<TaskFlags task={task({ isReady: false, status: 'in_progress' })} now={NOW} />);
    expect(early).toMatch(
      /<span class="[^"]*bg-amber-chip[^"]*font-semibold[^"]*"[^>]*><svg[^>]*>.*<\/svg>started early</,
    );
    expect(early).not.toContain('· blocked by');
  });

  it('shows the status chip first and "waiting on N" for a task not started', () => {
    const blockedByTasks = [
      { id: 'b1', title: 'One', status: 'todo' },
      { id: 'b3', title: 'Three', status: 'done' },
    ] as never;
    const html = renderStatic(
      <TaskFlags task={task({ isReady: false, status: 'todo', blockedByTasks, openQuestions: 1 })} now={NOW} />,
    );
    expect(html).toContain('waiting on 1<');
    expect(html.indexOf('>To do<')).toBeGreaterThan(-1);
    expect(html.indexOf('>To do<')).toBeLessThan(html.indexOf('needs input'));
    expect(html.indexOf('>To do<')).toBeLessThan(html.indexOf('waiting on 1'));
  });

  it('counts the open blockers on a task started early', () => {
    const blockedByTasks = [
      { id: 'b1', title: 'One', status: 'todo' },
      { id: 'b2', title: 'Two', status: 'in_progress' },
      { id: 'b3', title: 'Three', status: 'done' },
    ] as never;
    const html = renderStatic(
      <TaskFlags task={task({ isReady: false, status: 'in_progress', blockedByTasks })} now={NOW} />,
    );
    expect(html).toContain('started early · blocked by 2<');
  });

  it('flags archived and done-without-handoff tasks', () => {
    const html = renderStatic(
      <TaskFlags
        task={task({ status: 'done', archivedAt: '2026-10-08T11:00:00.000Z', subtasks: [{ status: 'todo' }] as never })}
        now={NOW}
      />,
    );
    expect(html).toContain('Archived <time dateTime="2026-10-08T11:00:00.000Z">1h ago</time>');
    // Alert family: amber, weight 600, warning icon; Archived = Meta neutral with the archive icon.
    expect(html).toMatch(
      /<span class="[^"]*bg-amber-chip[^"]*font-semibold[^"]*"[^>]*><svg[^>]*>.*?<\/svg>1 open subtask</,
    );
    expect(html).toMatch(
      /<span class="[^"]*bg-amber-chip[^"]*font-semibold[^"]*"[^>]*><svg[^>]*>.*?<\/svg>no handoff</,
    );
    expect(html).toMatch(
      /<span class="[^"]*bg-chip[^"]*"[^>]*><svg[^>]*><rect[^>]*><\/rect><path[^>]*><\/path><\/svg><span>Archived /,
    );
    expect(html).toContain('data-tip="The task was finished without a handoff summary (changed / files / remaining)"');
  });

  it('pluralises open subtasks and shows an unconfirmed DoD as an amber data ring', () => {
    const html = renderStatic(
      <TaskFlags
        task={task({
          status: 'done',
          summary: { changed: 'x', files: [], remaining: '' } as never,
          dodCheck: {
            checkedAt: '2026-10-08T11:00:00.000Z',
            items: [
              { id: 'd1', text: 'Tests', confirmed: true },
              { id: 'd2', text: 'Docs', confirmed: false },
            ],
          },
          subtasks: [{ status: 'todo' }, { status: 'in_progress' }, { status: 'done' }] as never,
        })}
        now={NOW}
      />,
    );
    expect(html).toContain('2 open subtasks<');
    expect(html).not.toContain('no handoff');
    expect(html).toMatch(/<span class="[^"]*font-mono[^"]*amber-ring[^"]*"[^>]*>DoD 1\/2</);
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
    const order = ['needs input', '>orphaned<', 'no handoff', 'open subtask', 'DoD 0/1', 'Archived'].map((n) => {
      const i = html.indexOf(n);
      expect(i, n).toBeGreaterThan(-1);
      return i;
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
