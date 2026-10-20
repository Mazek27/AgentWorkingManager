import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentAvatar } from './AgentAvatar';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('AgentAvatar', () => {
  it('shows the initials, named by the agent, accent chip for a live agent', () => {
    const html = renderStatic(
      <AgentAvatar agent={{ name: 'claude-code-1', lastSeenAt: ago(5_000), staleAt: null }} now={NOW} />,
    );
    expect(html).toContain('>CC<');
    expect(html).toContain('aria-label="claude-code-1"');
    expect(html).toContain('bg-accent-chip');
    expect(html).not.toContain('title=');
  });

  it('is amber for an idle agent', () => {
    const html = renderStatic(
      <AgentAvatar agent={{ name: 'docs', lastSeenAt: ago(60 * 60_000), staleAt: null }} now={NOW} />,
    );
    expect(html).toContain('bg-amber-chip');
    expect(html).toContain('>DO<');
  });
});
