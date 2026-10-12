import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { BulkActionBar, taskCount } from './BulkActionBar';

const t = (id: string, status: 'todo' | 'done' = 'todo', archivedAt: string | null = null) => ({ id, status, archivedAt });
const render = (tasks: ReturnType<typeof t>[], labels = [{ id: 'l1', name: 'bug' }]) =>
  renderStatic(
    <BulkActionBar
      projectId="p1"
      tasks={tasks}
      agents={[{ id: 'a1', name: 'alice' }]}
      milestones={[{ id: 'm1', name: 'v1' }]}
      labels={labels}
      onClear={() => {}}
    />,
  );

describe('BulkActionBar', () => {
  it('counts the selection', () => {
    expect(taskCount(1)).toBe('1 task');
    expect(taskCount(3)).toBe('3 tasks');
    const html = render([t('a'), t('b')]);
    expect(html).toContain('2 tasks selected');
    expect(html).toContain('aria-label="Bulk actions"');
  });

  it('offers status, priority, assignee, milestone and label actions, trash and clear', () => {
    const html = render([t('a')]);
    for (const label of ['Set status', 'Set priority', 'Set assignee', 'Set milestone', 'Add label', 'Remove label']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain('Move to trash');
    expect(html).toContain('Clear selection');
    expect(render([t('a')], [])).not.toContain('aria-label="Add label"');
  });

  it('enables Archive only when every selected task is done; Unarchive when all are archived', () => {
    expect(render([t('a'), t('b', 'done')])).toContain('data-tip="Only done tasks can be archived"');
    const done = render([t('a', 'done'), t('b', 'done')]);
    expect(done).not.toContain('Only done tasks can be archived');
    expect(done).toContain('>Archive<');
    expect(render([t('a', 'done', '2026-10-01T00:00:00.000Z')])).toContain('>Unarchive<');
  });
});
