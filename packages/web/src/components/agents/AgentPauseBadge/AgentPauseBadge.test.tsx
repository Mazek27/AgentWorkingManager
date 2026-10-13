import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentPauseBadge, agentPauseTip } from './AgentPauseBadge';

const NOW = Date.parse('2026-10-13T08:10:00.000Z');
const T = '2026-10-13T08:00:00.000Z';
const normal = { pausedAt: null, pauseReason: null, pausedBy: null, stopRequestedAt: null, stopReason: null };

describe('AgentPauseBadge', () => {
  it('shows nothing for a working agent', () => {
    expect(agentPauseTip(normal, NOW)).toBeNull();
    expect(renderStatic(<AgentPauseBadge agent={normal} now={NOW} />)).toBe('');
  });

  it('shows paused with who and why', () => {
    const agent = { ...normal, pausedAt: T, pausedBy: 'Karol', pauseReason: 'wrong branch' };
    expect(agentPauseTip(agent, NOW)).toMatch(/^Paused by Karol .+: wrong branch$/);
    const html = renderStatic(<AgentPauseBadge agent={agent} now={NOW} />);
    expect(html).toContain('>paused<');
    expect(html).toContain('bg-amber-chip');
    expect(html).not.toContain('font-semibold');
    expect(html).toContain('<svg');
  });

  it('shows stopping when a stop is requested (wins over a pause)', () => {
    const agent = { ...normal, pausedAt: T, stopRequestedAt: T, stopReason: 'enough' };
    expect(agentPauseTip(agent, NOW)).toMatch(/^Stop requested .+: enough$/);
    const html = renderStatic(<AgentPauseBadge agent={agent} now={NOW} />);
    expect(html).toContain('>stopping<');
    expect(html).toContain('bg-red-bg');
    expect(html).toContain('<svg');
  });
});
