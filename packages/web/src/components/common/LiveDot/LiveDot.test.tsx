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
    expect(live).toContain('animate-ping');
    expect(live).toContain('bg-green');
  });
});
