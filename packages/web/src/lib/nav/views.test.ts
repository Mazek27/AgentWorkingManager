import { type SavedView, VIEW_QUERY_KEYS } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { FILTER_PARAMS } from '@/lib/tasks/taskFilters';
import { defaultViewRedirect, matchingView, sameView, sidebarViews, viewHref, viewQueryFrom } from './views';

const view = (
  id: string,
  name: string,
  tab: SavedView['tab'],
  query: SavedView['query'],
  isDefault = false,
): SavedView => ({
  id,
  projectId: 'p1',
  name,
  tab,
  query,
  isDefault,
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z',
});
const params = (s: string) => new URLSearchParams(s);

describe('VIEW_QUERY_KEYS', () => {
  it('are exactly the List / Board filter params (a new filter cannot be silently dropped from views)', () => {
    expect(new Set<string>(VIEW_QUERY_KEYS)).toEqual(new Set<string>(FILTER_PARAMS));
    expect(VIEW_QUERY_KEYS).not.toContain('trash');
  });
});

describe('viewQueryFrom', () => {
  it('keeps whitelisted non-empty params in a stable order, drops the rest and the default sort', () => {
    const q = viewQueryFrom(
      params('sort=priority&q=%20bug%20&trash=1&at=2026-01-01&agent=&label=none&priority=p0,p1&foo=1'),
    );
    expect(q).toEqual({ q: 'bug', label: 'none', priority: 'p0,p1', sort: 'priority' });
    expect(Object.keys(q)).toEqual(['q', 'priority', 'label', 'sort']);
    expect(viewQueryFrom(params('sort=position'))).toEqual({});
    expect(viewQueryFrom(params('priority=p0&q=x'))).toEqual(viewQueryFrom(params('q=x&priority=p0')));
  });
});

describe('fields param in views', () => {
  it('is stored as is and reproduced by the view URL', () => {
    const fields = 'f1:o1,o2;f2:1..5';
    const enc = new URLSearchParams({ fields }).toString();
    expect(viewQueryFrom(params(`${enc}&trash=1`))).toEqual({ fields });
    const v = view('v', 'a', 'list', { fields });
    expect(viewHref('p1', v)).toBe(`/projects/p1/list?${enc}`);
    expect(sameView(v, 'list', params(enc))).toBe(true);
    expect(sameView(v, 'list', params(''))).toBe(false);
  });
});

describe('viewHref', () => {
  it('is the tab URL with the stored params, no view id', () => {
    expect(viewHref('p1', view('v', 'a', 'list', { sort: 'priority', priority: 'p0' }))).toBe(
      '/projects/p1/list?priority=p0&sort=priority',
    );
    expect(viewHref('p1', view('v', 'a', 'board', {}))).toBe('/projects/p1');
    expect(viewHref('p 1', view('v', 'a', 'board', { q: 'a b' }))).toBe('/projects/p%201?q=a+b');
  });
});

describe('sameView / matchingView', () => {
  const urgent = view('v1', 'Urgent', 'list', { priority: 'p0', sort: 'priority' });
  const all = view('v2', 'Everything', 'board', {});
  it('compares the tab and the normalised params (order, empty values, default sort and foreign params ignored)', () => {
    expect(sameView(urgent, 'list', params('sort=priority&priority=p0'))).toBe(true);
    expect(sameView(urgent, 'list', params('priority=p0&sort=priority&trash=1&agent='))).toBe(true);
    expect(sameView(urgent, 'board', params('priority=p0&sort=priority'))).toBe(false);
    expect(sameView(urgent, 'list', params('priority=p0'))).toBe(false);
    expect(sameView(urgent, null, params('priority=p0&sort=priority'))).toBe(false);
    expect(sameView(all, 'board', params('sort=position'))).toBe(true);
  });
  it('group is part of a view: ?group=priority matches a board view with group priority, and round-trips', () => {
    const lanes = view('v3', 'Lanes', 'board', { group: 'priority' });
    expect(sameView(lanes, 'board', params('group=priority'))).toBe(true);
    expect(sameView(lanes, 'board', params(''))).toBe(false);
    expect(matchingView([all, lanes], 'board', params('group=priority'))).toBe(lanes);
    expect(viewHref('p1', lanes)).toBe('/projects/p1?group=priority');
  });

  it('a field grouping (group=field:<id>) is part of a view and round-trips', () => {
    const lanes = view('v4', 'By severity', 'board', { group: 'field:fSev' });
    expect(sameView(lanes, 'board', params('group=field:fSev'))).toBe(true);
    expect(sameView(lanes, 'board', params('group=field%3AfSev'))).toBe(true);
    expect(sameView(lanes, 'board', params('group=field:other'))).toBe(false);
    expect(matchingView([all, lanes], 'board', params('group=field:fSev'))).toBe(lanes);
    expect(new URL(viewHref('p1', lanes), 'http://x').searchParams.get('group')).toBe('field:fSev');
  });

  it('finds the matching view or undefined', () => {
    const views = [urgent, all];
    expect(matchingView(views, 'board', params(''))).toBe(all);
    expect(matchingView(views, 'list', params('priority=p0&sort=priority'))).toBe(urgent);
    expect(matchingView(views, 'list', params('priority=p1'))).toBeUndefined();
  });
});

describe('defaultViewRedirect', () => {
  const def = view('v1', 'Mine', 'list', { agent: 'a1' }, true);
  const board = view('v2', 'Board default', 'board', {}, true);
  it('redirects only on Board / List without a query string when a default exists', () => {
    expect(defaultViewRedirect('p1', [def], { tab: 'board', search: '' })).toBe('/projects/p1/list?agent=a1');
    expect(defaultViewRedirect('p1', [def], { tab: 'list', search: '?' })).toBe('/projects/p1/list?agent=a1');
    expect(defaultViewRedirect('p1', [def], { tab: 'list', search: '?q=x' })).toBeNull();
    expect(defaultViewRedirect('p1', [def], { tab: 'settings', search: '' })).toBeNull();
    expect(defaultViewRedirect('p1', [def], { tab: null, search: '' })).toBeNull();
    expect(defaultViewRedirect('p1', [view('v3', 'x', 'list', {})], { tab: 'board', search: '' })).toBeNull();
  });

  it('does not redirect to the URL it is already on', () => {
    expect(defaultViewRedirect('p1', [board], { tab: 'board', search: '' })).toBeNull();
    expect(defaultViewRedirect('p1', [board], { tab: 'list', search: '' })).toBe('/projects/p1');
  });
});

describe('sidebarViews', () => {
  it('lists the views with their URLs and marks the one the page shows', () => {
    const views = [view('1', 'Urgent', 'list', { priority: 'p0' }, true), view('2', 'Board', 'board', {})];
    const s = sidebarViews('p1', views, { tab: 'list', search: '?priority=p0' });
    expect(s).toEqual({
      projectId: 'p1',
      items: [
        {
          id: '1',
          name: 'Urgent',
          label: 'List · Urgent',
          href: '/projects/p1/list?priority=p0',
          isDefault: true,
          active: true,
        },
        { id: '2', name: 'Board', label: 'Board · Board', href: '/projects/p1', isDefault: false, active: false },
      ],
    });
    expect(sidebarViews('p1', views, { tab: 'settings', search: '' }).items.some((i) => i.active)).toBe(false);
  });
});
