import type { SavedView } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SaveViewDialog } from './SaveViewDialog';
import { SaveViewForm } from './SaveViewForm';

const existing: SavedView = {
  id: 'v1',
  projectId: 'p1',
  name: 'Urgent',
  tab: 'list',
  query: { priority: 'p0' },
  isDefault: false,
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z',
};

describe('SaveViewForm', () => {
  it('saving: empty name field (required, 60 chars), "Open by default" and a disabled "Save view" until named', () => {
    const html = renderStatic(
      <SaveViewForm projectId="p1" tab="list" query={{ q: 'x' }} view={null} onDone={() => {}} />,
    );
    expect(html).toContain('id="view-name"');
    expect(html).toContain('maxLength="60"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('Open by default');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save view<\/button>/);
  });

  it('renaming: the current name, no default toggle, a "Rename" button', () => {
    const html = renderStatic(<SaveViewForm projectId="p1" tab="list" query={{}} view={existing} onDone={() => {}} />);
    expect(html).toContain('value="Urgent"');
    expect(html).not.toContain('Open by default');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Rename<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Rename<\/button>/);
  });
});

describe('SaveViewDialog', () => {
  it('renders nothing while closed (the dialog is portalled)', () => {
    expect(
      renderStatic(
        <SaveViewDialog projectId="p1" tab="board" query={{}} view={null} open={false} onOpenChange={() => {}} />,
      ),
    ).toBe('');
  });
});
