import { describe, expect, it } from 'vitest';
import type { TaskDetail } from '@/api/queries/taskDetail';
import { renderStatic } from '@/test/renderStatic';
import { RelationsValue } from './RelationsValue';

const noop = () => {};
const rel = (id: string, title: string, relation: 'relates' | 'duplicates' | 'duplicatedBy') => ({
  id,
  title,
  status: 'todo' as const,
  relation,
  createdAt: '2026-10-08T00:00:00.000Z',
});

function html(relations: TaskDetail['relations'], candidates = [{ id: 'c1', title: 'Cand', status: 'todo' as const }]) {
  return renderStatic(
    <RelationsValue
      task={{ projectId: 'p1', status: 'todo', relations }}
      candidates={candidates}
      pending={false}
      onAdd={noop}
      onRemove={noop}
    />,
  );
}

describe('RelationsValue', () => {
  it('shows none for an empty list and tolerates a missing field', () => {
    expect(html([])).toContain('none');
    expect(html(undefined as unknown as TaskDetail['relations'])).toContain('none');
  });

  it('renders chips with side labels and remove buttons', () => {
    const out = html([rel('a', 'Alpha', 'relates'), rel('b', 'Beta', 'duplicates'), rel('c', 'Gamma', 'duplicatedBy')]);
    expect(out).toContain('relates to');
    expect(out).toContain('duplicate of');
    expect(out).toContain('duplicated by');
    expect(out).toContain('aria-label="Remove relation Alpha"');
    expect(out).not.toContain('>none<');
  });

  it('shows the side as a muted chip, then the related task status as a State chip', () => {
    const out = html([{ ...rel('a', 'Alpha', 'relates'), status: 'in_progress' }]);
    expect(out).toMatch(/<span class="[^"]*text-muted[^"]*"[^>]*>relates to<\/span>/);
    expect(out).toMatch(/relates to<\/span>.*In progress<\/span>/);
    expect(out).toMatch(
      /<span class="[^"]*font-semibold[^"]*"[^>]*><span aria-hidden="true"[^>]*><\/span>In progress<\/span>/,
    );
  });

  it('shows the task key as the link with the title in the tooltip, and falls back to the title', () => {
    const out = html([{ ...rel('a', 'Alpha', 'relates'), key: 'AWM-262' }, rel('b', 'Beta', 'duplicates')]);
    expect(out).toContain('>AWM-262<');
    expect(out).toContain('data-tip="Alpha"');
    expect(out).toContain('data-tip="Beta"');
    expect(out).toContain('>Beta');
    expect(out.indexOf('AWM-262')).toBeLessThan(out.indexOf('relates to'));
  });

  it('offers Add relation only with candidates', () => {
    expect(html([])).toContain('aria-label="Add relation"');
    expect(html([], [])).not.toContain('Add relation');
  });
});
