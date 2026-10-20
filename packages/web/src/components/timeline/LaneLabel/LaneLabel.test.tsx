import type { TimelineLane } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { LaneLabel } from './LaneLabel';

const local = (h: number, m = 0) => new Date(2026, 0, 15, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const now = local(15);

const session = { start: iso(local(12, 26)), end: iso(now), open: true, eventCount: 23, taskIds: ['t1', 't2', 'gone'] };

const lane: TimelineLane = {
  agentId: 'a1',
  name: 'main',
  live: true,
  lastSeenAt: iso(now),
  staleAt: null,
  eventCount: 23,
  sessions: [session],
  markers: [],
};

describe('LaneLabel', () => {
  it('shows the name over a green Live state line', () => {
    const html = renderStatic(<LaneLabel lane={lane} nowMs={now} />);
    expect(html).toContain('text-[13px] font-semibold');
    expect(html).toContain('main');
    expect(html).toMatch(/data-lane-state="live"[^>]*text-green-deep.*bg-green.*Live/s);
  });

  it('colours idle amber and stale red', () => {
    const idle = renderStatic(<LaneLabel lane={{ ...lane, lastSeenAt: iso(now - 3 * 3_600_000) }} nowMs={now} />);
    expect(idle).toContain('text-amber-text');
    expect(idle).toContain('Idle');
    const stale = renderStatic(<LaneLabel lane={{ ...lane, staleAt: iso(now) }} nowMs={now} />);
    expect(stale).toContain('text-red-text');
    expect(stale).toContain('Stale');
  });

  it('draws the UI lane with a grey UI edits line', () => {
    const ui: TimelineLane = {
      ...lane,
      agentId: null,
      name: 'You (UI)',
      live: false,
      lastSeenAt: null,
      sessions: [session, session],
    };
    const html = renderStatic(<LaneLabel lane={ui} nowMs={now} />);
    expect(html).not.toContain('bg-green');
    expect(html).toContain('data-lane-state="ui"');
    expect(html).toContain('text-muted');
    expect(html).toContain('You (UI)');
    expect(html).toContain('UI edits');
  });

  it('shows a purple Waiting on you state when the lane waits on a human', () => {
    const html = renderStatic(<LaneLabel lane={{ ...lane, waitingOnHuman: true }} nowMs={now} />);
    expect(html).toMatch(/data-lane-state="waiting"[^>]*text-purple-text/);
    expect(html).toContain('Waiting on you');
  });
});
