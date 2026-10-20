import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { decisionsUrl } from '@/api/queries';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { testDecision as dec } from '@/test/decisions';
import { renderStatic } from '@/test/renderStatic';
import { TaskDecisions } from './TaskDecisions';

const NOW = Date.parse('2026-10-09T12:00:00.000Z');
const task = { id: 't1', projectId: 'p1' } as unknown as TaskDetail;

describe('TaskDecisions', () => {
  it('lists the decisions of the task, newest first, with a link to the whole log', () => {
    const html = renderStatic(<TaskDecisions task={task} now={NOW} />, {
      data: [
        [
          keys.decisionsFor('p1', 't1'),
          [
            dec(2, 'accepted', { taskId: 't1', taskTitle: 'Pick a DB' }),
            dec(5, 'proposed', { taskId: 't1', taskTitle: 'Pick a DB' }),
          ],
        ],
      ],
    });
    expect(html).toContain('id="task-decisions-heading"');
    expect(html).toContain('Decisions from this task');
    expect(html).toContain('href="/projects/p1/notes#decisions"');
    expect(html.indexOf('ADR-5')).toBeLessThan(html.indexOf('ADR-2'));
    // The task's own title is not repeated on its page.
    expect(html).not.toContain('Pick a DB');
  });

  it('renders nothing while the task has no decisions', () => {
    expect(renderStatic(<TaskDecisions task={task} now={NOW} />, { data: [[keys.decisionsFor('p1', 't1'), []]] })).toBe(
      '',
    );
    expect(decisionsUrl('p1', 't 1')).toBe('/api/projects/p1/decisions?taskId=t%201');
    expect(decisionsUrl('p1')).toBe('/api/projects/p1/decisions');
  });
});
