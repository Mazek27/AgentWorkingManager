import type { TaskRef } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { BlockedByValue } from './BlockedByValue';

const noop = () => {};
const cand: TaskRef[] = [{ id: 'c1', title: 'Cand', status: 'todo' }];

function html(blockedByTasks: TaskRef[], candidates: TaskRef[] = cand) {
  return renderStatic(
    <BlockedByValue
      task={{ projectId: 'p1', blockedByTasks }}
      candidates={candidates}
      pending={false}
      onAdd={noop}
      onRemove={noop}
    />,
  );
}

describe('BlockedByValue', () => {
  it('shows none when empty', () => {
    expect(html([])).toContain('none');
  });

  it('shows the key as the link text with the title kept for tooltip, screen readers and remove', () => {
    const out = html([{ id: 'a', key: 'AWM-280', title: 'Alpha task', status: 'in_review' }]);
    expect(out).toContain('>AWM-280<');
    expect(out).toContain('data-tip="Alpha task"');
    expect(out).toContain('> Alpha task<');
    expect(out).toContain('In review');
    expect(out).toContain('aria-label="Remove dependency Alpha task"');
    expect(out).not.toContain('✓');
  });

  it('falls back to the title when the key is missing', () => {
    const out = html([{ id: 'a', key: null, title: 'Alpha task', status: 'todo' }]);
    expect(out).toContain('>Alpha task');
    expect(out).not.toContain('data-task-key');
  });

  it('renders a status chip for done and open prerequisites', () => {
    const out = html([
      { id: 'a', key: 'AWM-1', title: 'A', status: 'done' },
      { id: 'b', key: 'AWM-2', title: 'B', status: 'in_progress' },
    ]);
    expect(out).toMatch(/Done<\/span>/);
    expect(out).toMatch(/In progress<\/span>/);
  });

  it('offers Add dependency only with candidates', () => {
    expect(html([])).toContain('aria-label="Add dependency"');
    expect(html([], [])).not.toContain('Add dependency');
  });
});
