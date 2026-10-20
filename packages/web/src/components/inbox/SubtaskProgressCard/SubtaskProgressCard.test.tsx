import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskProgressCard } from './SubtaskProgressCard';

const sub = (
  id: string,
  title: string,
  status: string,
  model: string | null = null,
  deletedAt: string | null = null,
) => ({
  id,
  title,
  status,
  model,
  deletedAt,
});
const taskWith = (subtasks: ReturnType<typeof sub>[]) => ({ subtasks }) as unknown as TaskDetail;

describe('SubtaskProgressCard', () => {
  it('shows the count, the current in-progress subtask and its model', () => {
    const html = renderStatic(
      <SubtaskProgressCard
        task={taskWith([
          sub('1', 'First', 'done'),
          sub('2', 'Second', 'todo'),
          sub('3', 'Third', 'in_progress', 'opus'),
          sub('4', 'Gone', 'in_progress', null, 'x'),
        ])}
      />,
    );
    expect(html).toContain('Subtasks');
    expect(html).toContain('1 / 3');
    expect(html).toContain('Third');
    expect(html).toContain('opus');
    expect(html).not.toContain('Second');
    expect(html).not.toContain('Gone');
  });
  it('falls back to the first todo', () => {
    const html = renderStatic(
      <SubtaskProgressCard task={taskWith([sub('1', 'First', 'done'), sub('2', 'Second', 'todo')])} />,
    );
    expect(html).toContain('Second');
  });
  it('says so when there are no subtasks', () => {
    expect(renderStatic(<SubtaskProgressCard task={taskWith([])} />)).toContain('No subtasks.');
  });
});
