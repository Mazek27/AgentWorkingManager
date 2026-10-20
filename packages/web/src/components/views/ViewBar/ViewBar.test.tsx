import type { SavedView } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ViewBar } from './ViewBar';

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

const render = (route: string, tab: 'board' | 'list', views: SavedView[]) =>
  renderStatic(<ViewBar projectId="p1" tab={tab} />, { route, data: [[keys.views('p1'), views]] });

describe('ViewBar', () => {
  it('always offers "Save view"; without a matching view there is no name and no menu', () => {
    const html = render('/projects/p1/list?priority=p1', 'list', [view('v1', 'Urgent', 'list', { priority: 'p0' })]);
    expect(html).toContain('aria-label="Saved view"');
    expect(html).toContain('>Save view</button>');
    expect(html).not.toContain('View:');
    expect(html).not.toContain('Manage view');
  });

  it('shows the active view (same tab and params) with its manage menu trigger', () => {
    const html = render('/projects/p1/list?sort=priority&priority=p0', 'list', [
      view('v1', 'Urgent', 'list', { priority: 'p0', sort: 'priority' }),
    ]);
    expect(html).toContain('View: ');
    expect(html).toContain('>Urgent</span>');
    expect(html).toContain('aria-label="Manage view Urgent"');
    expect(html).not.toContain('(default)');
  });

  it('marks a default view, and a view of the other tab is not active', () => {
    const def = render('/projects/p1', 'board', [view('v2', 'Everything', 'board', {}, true)]);
    expect(def).toContain('>Everything</span>');
    expect(def).toContain('(default)');
    expect(render('/projects/p1/list', 'list', [view('v2', 'Everything', 'board', {}, true)])).not.toContain('View:');
  });

  it('renders before the views load (no name, still "Save view")', () => {
    const html = renderStatic(<ViewBar projectId="p1" tab="board" />, { route: '/projects/p1' });
    expect(html).toContain('>Save view</button>');
    expect(html).not.toContain('View:');
  });
});
