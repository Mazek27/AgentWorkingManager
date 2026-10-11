import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentRoleBadge } from './AgentRoleBadge';

describe('AgentRoleBadge', () => {
  it('shows the role with a tooltip and an aria-label', () => {
    const html = renderStatic(<AgentRoleBadge role="reviewer" />);
    expect(html).toContain('>reviewer<');
    expect(html).toContain('aria-label="Role: reviewer"');
    expect(html).toContain('data-tip="Reviewer: reviews the changes of a task"');
  });

  it('renders nothing without a role', () => {
    expect(renderStatic(<AgentRoleBadge role={null} />)).toBe('');
  });
});
