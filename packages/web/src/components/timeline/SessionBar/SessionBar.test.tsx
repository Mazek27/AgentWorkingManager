import type { TimelineLane } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { IdleGap } from './IdleGap';
import { SessionBar } from './SessionBar';
import { WaitingSpan } from './WaitingSpan';

const local = (h: number, m = 0) => new Date(2026, 0, 15, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const now = local(15);
const win = { fromMs: local(9), toMs: local(17), nowMs: now };
const session = { start: iso(local(12)), end: iso(local(14, 14)), open: false, eventCount: 5, taskIds: ['t1'] };
const lane: TimelineLane = {
  agentId: 'a1',
  name: 'main',
  live: true,
  lastSeenAt: iso(now),
  staleAt: null,
  eventCount: 5,
  sessions: [session],
  markers: [],
};
const props = {
  lane,
  session,
  win,
  keys: new Map([['t1', 'AWM-277']]),
  selected: false,
  pinned: false,
  onPreview: () => {},
  onToggle: () => {},
};

describe('SessionBar', () => {
  it('shows the task key and duration inside a toned bar', () => {
    const html = renderStatic(<SessionBar {...props} />);
    expect(html).toContain('AWM-277 · 2h14');
    expect(html).toContain('bg-accent-chip');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="main, 12:00-14:14');
    expect(html).toContain('left:min(37.5%,');
    expect(html).toContain('rounded-seg');
  });

  it('keeps a bar at the right edge inside the track and drops the text of a very narrow one', () => {
    const edge = { ...session, start: iso(local(16, 59)), end: iso(local(17)), open: true };
    const html = renderStatic(<SessionBar {...props} session={edge} />);
    expect(html).toMatch(/left:min\([\d.]+%, calc\(100% - max\(6px,/);
    expect(html).toContain('px-0');
    expect(html).not.toContain('AWM-277');
  });

  it('marks an open, pinned selection', () => {
    const open = { ...session, open: true };
    const html = renderStatic(<SessionBar {...props} session={open} selected pinned />);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('ring-fg');
    expect(html).toContain('--awm-accent-glow');
  });

  it('draws a hatched idle gap and skips an empty one', () => {
    const html = renderStatic(<IdleGap fromMs={local(13)} toMs={local(15)} win={win} />);
    expect(html).toContain('data-idle-gap');
    expect(html).toContain('repeating-linear-gradient(45deg');
    expect(html).toContain('aria-hidden="true"');
    expect(renderStatic(<IdleGap fromMs={local(13)} toMs={local(13)} win={win} />)).toBe('');
  });

  it('draws one bar per segment, each with its task key and duration, all ringed when selected', () => {
    const segments = [
      { taskId: 't1', start: iso(local(12)), end: iso(local(13)), eventCount: 2 },
      { taskId: null, start: iso(local(13)), end: iso(local(14, 14)), eventCount: 3 },
    ];
    const html = renderStatic(<SessionBar {...props} session={{ ...session, segments }} selected />);
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).toContain('AWM-277 · 1h00');
    expect(html).toContain('>1h14<');
    expect(html).toContain('aria-label="main, 12:00-13:00 (1h 00m), 2 events"');
    expect(html.match(/ring-fg/g)).toHaveLength(2);
  });

  it('keeps the single bar for one segment', () => {
    const one = [{ taskId: 't1', start: session.start, end: session.end, eventCount: 5 }];
    const html = renderStatic(<SessionBar {...props} session={{ ...session, segments: one }} />);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('AWM-277 · 2h14');
  });

  it('draws a purple waiting bar and skips an empty one', () => {
    const html = renderStatic(<WaitingSpan span={{ from: local(12, 30), to: local(15, 15) }} win={win} />);
    expect(html).toContain('data-waiting-span');
    expect(html).toContain('bg-purple-chip');
    expect(html).toContain('waiting on human · 2h45');
    expect(renderStatic(<WaitingSpan span={{ from: local(13), to: local(13) }} win={win} />)).toBe('');
  });
});
