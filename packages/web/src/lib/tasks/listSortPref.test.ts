import { describe, expect, it } from 'vitest';
import type { ViewPrefStorage } from '@/lib/nav/viewPrefs';
import { listSortRestoreHref, readListSort, writeListSort } from './listSortPref';

const fake = (initial: Record<string, string> = {}): ViewPrefStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};

describe('list sort preference', () => {
  it('reads null when nothing or garbage is stored', () => {
    expect(readListSort('p1', fake())).toBeNull();
    expect(readListSort('p1', fake({ 'awm.view.list.p1.sort': 'nope' }))).toBeNull();
  });

  it('round-trips per project', () => {
    const s = fake();
    writeListSort('p1', 'priority', s);
    expect(s.data['awm.view.list.p1.sort']).toBe('priority');
    expect(readListSort('p1', s)).toBe('priority');
    expect(readListSort('p2', s)).toBeNull();
  });

  it('restores only on a bare List entry without a default view', () => {
    const bare = { tab: 'list' as const, search: '' };
    expect(listSortRestoreHref('p1', false, bare, 'due')).toBe('/projects/p1/list?sort=due');
    expect(listSortRestoreHref('p1', true, bare, 'due')).toBeNull();
    expect(listSortRestoreHref('p1', false, { tab: 'list', search: '?q=x' }, 'due')).toBeNull();
    expect(listSortRestoreHref('p1', false, { tab: 'board', search: '' }, 'due')).toBeNull();
    expect(listSortRestoreHref('p1', false, bare, 'position')).toBeNull();
    expect(listSortRestoreHref('p1', false, bare, null)).toBeNull();
  });
});
