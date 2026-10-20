import type { TimelineLane as LaneData } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { TimelineLane } from './TimelineLane';

const local = (h: number, m = 0) => new Date(2026, 0, 15, h, m).getTime();
const iso = (ms: number) => new Date(ms).toISOString();
const now = local(15);
const win = { fromMs: local(9), toMs: local(17), nowMs: now };
const s = (a: number, b: number) => ({ start: iso(a), end: iso(b), open: false, eventCount: 2, taskIds: ['t1'] });
const lane: LaneData = {
  agentId: 'a1',
  name: 'main',
  live: false,
  lastSeenAt: iso(now - 3 * 60 * 60_000),
  staleAt: null,
  eventCount: 4,
  sessions: [s(local(10), local(11)), s(local(12), local(13))],
  markers: [],
};
const render = (l: LaneData) =>
  renderStatic(
    <TimelineLane
      lane={l}
      win={win}
      projectId="p"
      titles={new Map()}
      keys={new Map([['t1', 'AWM-1']])}
      active={null}
      setActive={() => {}}
      showMarkers={false}
      last
    />,
  );

describe('TimelineLane', () => {
  it('draws idle gaps and no waiting bar without waiting spans', () => {
    const html = render(lane);
    expect(html).toContain('data-idle-gap');
    expect(html).not.toContain('data-waiting-span');
  });

  it('draws the uncovered waiting stretch as a purple bar and drops the idle gap it covers', () => {
    const html = render({
      ...lane,
      waitingOnHuman: true,
      waiting: [{ questionId: 'q', taskId: 't1', subtaskId: null, start: iso(local(10, 30)), end: iso(local(12, 30)) }],
    });
    expect(html).toContain('waiting on human · 1h00');
    expect(html).toContain('Waiting on you');
    expect(html).not.toContain('data-idle-gap');
  });
});
