import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LiveDot } from './LiveDot';

describe('LiveDot', () => {
  it('idle is grey by default and amber with emphasis; stale red; waiting purple; live pulses green', () => {
    expect(renderToStaticMarkup(<LiveDot state="idle" />)).toContain('bg-dot-idle');
    expect(renderToStaticMarkup(<LiveDot state="idle" emphasis />)).toContain('bg-amber');
    expect(renderToStaticMarkup(<LiveDot state="stale" />)).toContain('bg-red');
    expect(renderToStaticMarkup(<LiveDot state="waiting" />)).toContain('bg-purple');
    const live = renderToStaticMarkup(<LiveDot state="live" />);
    expect(live).not.toContain('animate-ping');
    expect(live).not.toContain('awm-ring');
    expect(live).toContain('bg-green');
  });

  it('renders no ring on first render, even with seenAt', () => {
    expect(renderToStaticMarkup(<LiveDot state="live" seenAt="2026-01-01T00:00:00Z" />)).not.toContain('awm-ring');
  });

  it('is a named image (default: the state) with the same text as tooltip', () => {
    const idle = renderToStaticMarkup(<LiveDot state="idle" />);
    expect(idle).toContain('role="img"');
    expect(idle).toContain('aria-label="Idle"');
    expect(idle).toContain('data-tip="Idle"');
    expect(renderToStaticMarkup(<LiveDot state="live" />)).toContain('aria-label="Live"');
    expect(renderToStaticMarkup(<LiveDot state="stale" label="Stale since 5m" />)).toContain(
      'aria-label="Stale since 5m"',
    );
    const legacy = renderToStaticMarkup(<LiveDot state="waiting" label="Waiting on 2 answers" />);
    expect(legacy).toContain('aria-label="Waiting on 2 answers"');
    expect(legacy).not.toContain('title=');
  });
});
