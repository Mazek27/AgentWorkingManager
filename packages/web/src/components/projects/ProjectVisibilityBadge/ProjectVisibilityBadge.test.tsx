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
});
