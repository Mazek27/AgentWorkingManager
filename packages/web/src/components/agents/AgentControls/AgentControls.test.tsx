import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { AgentControls, type ControlledAgent } from './AgentControls';

const base: ControlledAgent = {
  id: 'a1',
  name: 'impl-1',
  removedAt: null,
  pausedAt: null,
  pauseReason: null,
  pausedBy: null,
  stopRequestedAt: null,
  stopReason: null,
};
const T = '2026-10-13T08:00:00.000Z';

const noIcons = (html: string) => html.replace(/<svg.*?<\/svg>/g, '');
const buttons = (html: string) => [...noIcons(html).matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe('AgentControls', () => {
  it('offers Pause and Stop for a working agent', () => {
    const html = renderStatic(<AgentControls agent={base} />);
    expect(buttons(html)).toEqual(['Pause', 'Stop']);
    expect(html).toContain('data-tip="Ask impl-1 to release its task and end its turn"');
  });

  it('offers Resume for a paused agent', () => {
    expect(buttons(renderStatic(<AgentControls agent={{ ...base, pausedAt: T, pauseReason: 'wait' }} />))).toEqual([
      'Resume',
      'Stop',
    ]);
  });

  it('disables Pause and offers Cancel stop while a stop is pending', () => {
    const html = renderStatic(<AgentControls agent={{ ...base, stopRequestedAt: T }} compact />);
    expect(buttons(html)).toEqual(['Pause', 'Cancel stop']);
    expect(noIcons(html)).toMatch(/<button[^>]*disabled=""[^>]*>Pause<\/button>/);
  });

  it('renders nothing for a removed agent', () => {
    expect(renderStatic(<AgentControls agent={{ ...base, removedAt: T }} />)).toBe('');
  });
});
