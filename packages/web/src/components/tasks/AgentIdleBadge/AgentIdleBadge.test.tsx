import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentIdleBadge } from './AgentIdleBadge';

const NOW = Date.parse('2026-10-13T08:10:00.000Z');

describe('AgentIdleBadge', () => {
  it('amber Alert badge: semantic, pause icon, idle duration in the tip', () => {
    const html = renderStatic(
      <AgentIdleBadge agent={{ name: 'claude-1', lastSeenAt: '2026-10-13T08:00:00.000Z' }} now={NOW} />,
    );
    expect(html).toContain('>agent idle<');
    expect(html).toContain('bg-amber-chip');
    expect(html).toContain('font-semibold');
    expect(html).toContain('<svg');
    expect(html).toMatch(/data-tip="claude-1 has not called the server for 10 ?m/);
  });
});
