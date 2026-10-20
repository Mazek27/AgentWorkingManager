import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { CriteriaSection } from './CriteriaSection';

function make(status: string, done: boolean[]): TaskDetail {
  const criteria = done.map((d, i) => ({ id: `c${i}`, taskId: 't1', text: `Criterion ${i}`, done: d, position: i }));
  return {
    id: 't1',
    projectId: 'p1',
    status,
    criteria,
    criteriaCounts: { total: criteria.length, done: criteria.filter((c) => c.done).length },
  } as unknown as TaskDetail;
}

describe('CriteriaSection', () => {
  it('shows done/total, the checkbox state and aria-labels', () => {
    const html = renderStatic(<CriteriaSection task={make('in_progress', [true, false])} />);
    expect(html).toContain('Acceptance criteria');
    expect(html).toContain('1/2');
    expect(html).toContain('aria-label="Tick Criterion 0"');
    expect(html).toContain('aria-label="Tick Criterion 1"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('line-through');
    expect(html).not.toContain('text-amber-text');
    expect(html).toContain('id="add-criterion"');
    expect(html).toContain('aria-label="Remove criterion"');
    expect(html).toContain('aria-label="Reorder"');
  });

  it('turns the header amber on a done task with an unticked criterion', () => {
    expect(renderStatic(<CriteriaSection task={make('done', [true, false])} />)).toContain('text-amber-text');
    expect(renderStatic(<CriteriaSection task={make('done', [true, true])} />)).not.toContain('text-amber-text');
  });

  it('shows the empty state with the add form', () => {
    const html = renderStatic(<CriteriaSection task={make('todo', [])} />);
    expect(html).toContain('No acceptance criteria yet.');
    expect(html).toContain('id="add-criterion"');
  });

  it('hides the add form and remove buttons when read-only', () => {
    const html = renderStatic(<CriteriaSection task={make('todo', [false])} readOnly />);
    expect(html).not.toContain('id="add-criterion"');
    expect(html).not.toContain('Remove criterion');
    expect(html).not.toContain('aria-label="Reorder"');
  });
});
