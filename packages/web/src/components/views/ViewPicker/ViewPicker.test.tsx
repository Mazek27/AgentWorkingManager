import { describe, expect, it } from 'vitest';
import type { SavedView } from '@awm/shared';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { ViewPicker } from './ViewPicker';
import { ViewPickerBody } from './ViewPickerBody';

const view = (id: string, name: string, tab: SavedView['tab'], isDefault = false): SavedView => ({
  id,
  projectId: 'p1',
  name,
  tab,
  query: {},
  isDefault,
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z',
});

describe('ViewPickerBody', () => {
  it('lists the views as buttons with the first highlighted, a filter box and the tab / default suffix', () => {
    const html = renderStatic(<ViewPickerBody views={[view('1', 'Urgent', 'list', true), view('2', 'Mine', 'board')]} onPick={() => {}} />);
    expect(html).toContain('aria-label="Find a view"');
    expect(html).toContain('aria-label="Saved views"');
    expect(html).toContain('>Urgent</span>');
    expect(html).toContain('list · default');
    expect(html).toContain('>Mine</span>');
    expect(html.match(/data-highlighted="true"/g)).toHaveLength(1);
    expect(html.indexOf('data-highlighted')).toBeLessThan(html.indexOf('Mine'));
  });

  it('explains how to get views when there are none', () => {
    const html = renderStatic(<ViewPickerBody views={[]} onPick={() => {}} />);
    expect(html).toContain('No saved views yet');
    expect(html).not.toContain('Find a view');
  });
});

describe('ViewPicker', () => {
  it('renders nothing while closed (the dialog is portalled)', () => {
    const html = renderStatic(<ViewPicker projectId="p1" open={false} onOpenChange={() => {}} />, {
      data: [[keys.views('p1'), [view('1', 'Urgent', 'list')]]],
    });
    expect(html).toBe('');
  });
});
