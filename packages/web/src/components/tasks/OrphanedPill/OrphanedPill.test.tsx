import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { OrphanedPill } from './OrphanedPill';

describe('OrphanedPill', () => {
  it('red Alert pill with icon and the agent name in the tip', () => {
    const html = renderStatic(<OrphanedPill task={{ orphaned: true, assignedAgent: { name: 'claude-1' } }} />);
    expect(html).toContain('>orphaned<');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('font-semibold');
    expect(html).toContain('<svg');
    expect(html).toContain('claude-1 stopped responding');
  });

  it('renders nothing for a task that is not orphaned', () => {
    expect(renderStatic(<OrphanedPill task={{ orphaned: false, assignedAgent: null }} />)).toBe('');
  });
});
