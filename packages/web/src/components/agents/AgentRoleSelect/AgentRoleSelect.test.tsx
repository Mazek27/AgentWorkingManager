import { AGENT_ROLES } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentRoleSelect, agentRoleOptions } from './AgentRoleSelect';

describe('AgentRoleSelect', () => {
  it('offers "No role" plus every role', () => {
    expect(agentRoleOptions().map((o) => o.value)).toEqual(['', ...AGENT_ROLES]);
    expect(agentRoleOptions()[0]?.textValue).toBe('No role');
  });

  it('shows the stored role as a badge in a labelled combobox trigger', () => {
    const html = renderStatic(<AgentRoleSelect agent={{ id: 'a1', name: 'impl-1', role: 'reviewer' }} />);
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-label="Role of impl-1"');
    expect(html).toContain('>reviewer<');
  });

  it('shows "no role" for an agent without one', () => {
    const html = renderStatic(<AgentRoleSelect agent={{ id: 'a2', name: 'plain', role: null }} />);
    expect(html).toContain('>no role<');
  });
});
