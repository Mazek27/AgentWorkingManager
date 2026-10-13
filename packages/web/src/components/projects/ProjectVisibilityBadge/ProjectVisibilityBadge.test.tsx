import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ProjectVisibilityBadge } from './ProjectVisibilityBadge';

describe('ProjectVisibilityBadge', () => {
  it('renders a labelled lock with the tooltip for a restricted project', () => {
    const html = renderStatic(<ProjectVisibilityBadge visibility="restricted" />);
    expect(html).toContain('aria-label="Restricted project"');
    expect(html).toContain('data-tip="Restricted: only members and admins see this project"');
    expect(html).toContain('<svg');
  });

  it('renders nothing for an open project', () => {
    expect(renderStatic(<ProjectVisibilityBadge visibility="open" />)).toBe('');
  });

  it('chip: neutral Meta chip with lock + "restricted" or globe + "open"', () => {
    const r = renderStatic(<ProjectVisibilityBadge visibility="restricted" chip />);
    expect(r).toContain('restricted');
    expect(r).toContain('bg-chip');
    expect(r).toContain('<svg');
    expect(r).toContain('data-tip="Restricted: only members and admins see this project"');
    const o = renderStatic(<ProjectVisibilityBadge visibility="open" chip />);
    expect(o).toContain('>open<');
    expect(o).toContain('data-tip="Open: every user sees this project"');
  });
});
