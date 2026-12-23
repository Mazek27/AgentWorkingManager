import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { ParkedLines } from './ParkedLines';

const NOW = Date.parse('2026-10-13T12:00:00.000Z');
const task = (deadline: string, status: TaskDetail['status'] = 'in_progress') =>
  ({
    status,
    parked: [
      {
        agentId: 'a1',
        agentName: 'claude-1',
        kind: 'lease',
        target: 'merge-deploy',
        since: '2026-10-13T11:18:00.000Z',
        deadline,
      },
    ],
  }) as unknown as TaskDetail;

describe('ParkedLines', () => {
  it('one line with age, target, deadline and agent', () => {
    const html = renderStatic(<ParkedLines task={task('2026-10-13T12:30:00.000Z')} now={NOW} />);
    expect(html).toContain('Parked 42m: lease &quot;merge-deploy&quot;, until');
    expect(html).toContain('(claude-1)');
    expect(html).not.toContain('Wait overdue');
  });

  it('warns past the deadline; nothing on a done task or without a park', () => {
    const html = renderStatic(<ParkedLines task={task('2026-10-13T11:59:00.000Z')} now={NOW} />);
    expect(html).toContain('Wait overdue.');
    expect(html).toContain('bg-amber-chip');
    expect(renderStatic(<ParkedLines task={task('2026-10-13T12:30:00.000Z', 'done')} now={NOW} />)).toBe('');
    expect(renderStatic(<ParkedLines task={{ status: 'in_progress' } as TaskDetail} now={NOW} />)).toBe('');
  });
});
