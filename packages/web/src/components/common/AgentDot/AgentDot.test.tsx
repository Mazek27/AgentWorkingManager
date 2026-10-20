import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentDot } from './AgentDot';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('AgentDot', () => {
  it('live agent: pulsing green named "Live"', () => {
    const html = renderToStaticMarkup(<AgentDot agent={{ lastSeenAt: ago(10_000), staleAt: null }} now={NOW} />);
    expect(html).toContain('animate-ping');
    expect(html).toContain('aria-label="Live"');
    expect(html).toContain('data-tip="Live"');
  });

  it('idle agent: grey, amber with emphasis', () => {
    const agent = { lastSeenAt: ago(60 * 60_000), staleAt: null };
    expect(renderToStaticMarkup(<AgentDot agent={agent} now={NOW} />)).toContain('bg-dot-idle');
    const emph = renderToStaticMarkup(<AgentDot agent={agent} now={NOW} emphasis />);
    expect(emph).toContain('bg-amber');
    expect(emph).toContain('aria-label="Idle"');
  });

  it('stale agent: red, named with the stale time', () => {
    const html = renderToStaticMarkup(
      <AgentDot agent={{ lastSeenAt: ago(60 * 60_000), staleAt: ago(30 * 60_000) }} now={NOW} />,
    );
    expect(html).toContain('bg-red');
    expect(html).toMatch(/aria-label="Stale since [^"]+"/);
  });
});
