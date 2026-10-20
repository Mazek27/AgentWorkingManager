import type { TaskWithCounts } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SprintTaskSection } from './SprintTaskSection';

const task = (id: string, title: string): TaskWithCounts =>
  ({
    id,
    projectId: 'p1',
    title,
    status: 'todo',
    priority: 'p2',
    position: 1,
    estimate: 'S',
    actualMinutes: null,
    openQuestions: 0,
    labels: [],
    subtaskCounts: { total: 0, done: 0 },
    isReady: true,
  }) as unknown as TaskWithCounts;

describe('SprintTaskSection', () => {
  it('renders the title with the count, the rows and the footer', () => {
    const html = renderStatic(
      <SprintTaskSection
        title="Planned"
        tasks={[task('a', 'One'), task('b', 'Two')]}
        emptyText="Nothing."
        footer={<span>Planned: 2h</span>}
      />,
    );
    expect(html).toContain('Planned');
    expect(html).toContain('>2</span>');
    expect(html).toContain('One');
    expect(html).toContain('Two');
    expect(html).toContain('Planned: 2h');
    expect(html).not.toContain('Nothing.');
  });

  it('shows the empty text, and Loading while loading', () => {
    expect(
      renderStatic(<SprintTaskSection title="Completed" tasks={[]} emptyText="No tasks done in this sprint yet." />),
    ).toContain('No tasks done in this sprint yet.');
    expect(renderStatic(<SprintTaskSection title="Completed" tasks={[]} emptyText="x" loading />)).toContain(
      'Loading...',
    );
  });
});
