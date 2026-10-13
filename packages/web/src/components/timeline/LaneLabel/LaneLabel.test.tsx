import type { TimelineLane } from '@awm/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
  markers: [
    { at: iso(local(13)), kind: 'done', taskId: 't2', subtaskId: null },
    { at: iso(local(14)), kind: 'blocked', taskId: 't1', subtaskId: 's1' },
  ],
};


describe('LaneLabel', () => {
  it('shows the live dot, the name and the sessions summary', () => {
    const html = renderToStaticMarkup(<LaneLabel lane={lane} nowMs={now} />);
    expect(html).toContain('bg-green');
    expect(html).toContain('main');
    expect(html).toMatch(/data-lane-state=""[^>]*>.*bg-green.*live</s);
    expect(html).toContain('1 session · 2h 34m');
  });

  it('draws the UI lane without a dot and with the count only', () => {
    const ui: TimelineLane = { ...lane, agentId: null, name: 'You (UI)', live: false, lastSeenAt: null, sessions: [session, session] };
    const html = renderToStaticMarkup(<LaneLabel lane={ui} nowMs={now} />);
    expect(html).not.toContain('bg-green');
    expect(html).not.toContain('data-lane-state');
    expect(html).toContain('You (UI)');
    expect(html).toContain('2 sessions<');
  });
});
