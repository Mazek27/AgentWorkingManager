import type { TimelineLane } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SessionCard } from './SessionCard';

const local = (h: number, m = 0) => new Date(2026, 0, 15, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const now = local(15);
const win = { fromMs: local(0), toMs: now, nowMs: now };

const session = { start: iso(local(9, 20)), end: iso(now), open: true, eventCount: 23, taskIds: ['t1', 't2', 'gone'] };

const lane: TimelineLane = {
  agentId: 'a1',
  name: 'main',
  live: true,
  lastSeenAt: iso(now - 3 * 60_000 - 1000),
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

type Extra = {
  pinned?: boolean;
  model?: string;
  tokens?: number | null;
  defaultTasksOpen?: boolean;
  lane?: TimelineLane;
};
const render = (extra: Extra = {}) =>
  renderStatic(
    <SessionCard
      lane={extra.lane ?? lane}
      session={session}
      win={win}
      projectId="p1"
      titles={titles}
      pinned={extra.pinned ?? false}
      onClose={() => {}}
      model={extra.model}
      tokens={extra.tokens}
      defaultTasksOpen={extra.defaultTasksOpen}
    />,
  );

describe('SessionCard', () => {
  it('explains how to select without a session', () => {
    const html = renderStatic(
      <SessionCard
        lane={null}
        session={null}
        win={win}
        projectId="p1"
        titles={titles}
        pinned={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('aria-label="Selected session"');
    expect(html).toContain('Hover, focus or tap a bar');
    expect(html).not.toContain('Tasks touched');
  });

  it('shows name, state word, chips, caption and a collapsed tasks expander', () => {
    const html = render({ pinned: true });
    expect(html).toContain('>main<');
    expect(html).toContain('Idle');
    expect(html).toContain('>3 tasks<');
    expect(html).toContain('>5h 40m<');
    expect(html).toContain('>23 writes<');
    expect(html).toContain('inset_0_0_0_1px');
    expect(html).toContain('still running');
    expect(html).toContain('Session started 09:20, last call 3m ago.');
    expect(html).toContain('sm:w-[280px]');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Tasks touched (3)');
    expect(html).not.toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('Close session details');
  });

  it('omits the last call for the UI lane', () => {
    const ui: TimelineLane = { ...lane, agentId: null, name: 'UI edits', live: false, lastSeenAt: null };
    const html = render({ lane: ui });
    expect(html).toContain('Session started 09:20.');
    expect(html).not.toContain('last call');
  });

  it('uses the session end as the last call of a closed session', () => {
    const closed = { ...session, end: iso(now - 2 * 3_600_000), open: false };
    const html = renderStatic(
      <SessionCard
        lane={lane}
        session={closed}
        win={win}
        projectId="p1"
        titles={titles}
        pinned={false}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('Session started 09:20, last call 2h ago.');
  });

  it('lists task links with marker notes when open', () => {
    const html = render({ defaultTasksOpen: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('subtask blocked');
    expect(html).toContain('marked done');
    expect(html).toContain('text-green-deep');
    expect(html).toContain('deleted task');
  });

  it('colours the state word', () => {
    const html = render({ lane: { ...lane, lastSeenAt: iso(now) } });
    expect(html).toContain('text-green-deep');
    expect(html).toContain('Live');
  });

  it('hides Close when not pinned', () => {
    expect(render()).not.toContain('Close session details');
  });

  it('shows tokens and the model chip only when given', () => {
    const plain = render();
    expect(plain).not.toContain(' tok<');
    expect(plain).not.toContain('>sonnet<');
    const full = render({ model: 'sonnet', tokens: 41_200 });
    expect(full).toContain('>41k tok<');
    expect(full).toContain('>sonnet<');
  });

  it('shows the waiting state in purple', () => {
    const html = render({ lane: { ...lane, waitingOnHuman: true } });
    expect(html).toContain('Waiting on you');
    expect(html).toContain('text-purple-text');
  });
});
