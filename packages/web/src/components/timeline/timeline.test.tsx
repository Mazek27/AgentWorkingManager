import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { TimelineLane } from '@awm/shared';
import { LaneLabel } from './LaneLabel';
import { SessionPanel } from './SessionPanel';

const local = (h: number, m = 0) => new Date(2026, 0, 15, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const now = local(15);
const win = { fromMs: local(0), toMs: now, nowMs: now };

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
const titles = new Map([
  ['t1', 'Session timeline: zoom to range'],
  ['t2', 'Trash view with restore'],
]);

describe('LaneLabel', () => {
  it('shows the live dot, the name and the sessions summary', () => {
    const html = renderToStaticMarkup(<LaneLabel lane={lane} nowMs={now} />);
    expect(html).toContain('bg-green');
    expect(html).toContain('main');
    expect(html).toContain('1 session · 2h 34m');
  });

  it('draws the UI lane without a dot and with the count only', () => {
    const ui: TimelineLane = { ...lane, agentId: null, name: 'You (UI)', live: false, lastSeenAt: null, sessions: [session, session] };
    const html = renderToStaticMarkup(<LaneLabel lane={ui} nowMs={now} />);
    expect(html).not.toContain('bg-green');
    expect(html).toContain('You (UI)');
    expect(html).toContain('2 sessions<');
  });
});

describe('SessionPanel', () => {
  it('explains how to select without a session', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SessionPanel lane={null} session={null} win={win} projectId="p1" titles={titles} pinned={false} onClose={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain('aria-label="Selected session"');
    expect(html).toContain('Hover, focus or tap a bar');
    expect(html).not.toContain('Tasks touched');
  });

  it('lists the heading, subline, task links with marker notes and a Close button when pinned', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <SessionPanel lane={lane} session={session} win={win} projectId="p1" titles={titles} pinned onClose={() => {}} />
      </MemoryRouter>,
    );
    expect(html).toContain('main · 12:26 to now');
    expect(html).toContain('2h 34m · 23 writes · still running');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('subtask blocked');
    expect(html).toContain('marked done');
    expect(html).toContain('text-green-deep');
    expect(html).toContain('deleted task');
    expect(html).toContain('Close session details');
  });
});
