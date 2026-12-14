import type { CounterState } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { keys } from '@/api/keys';
import { renderStatic } from '@/test/renderStatic';
import { CounterList, CountersSection } from './CountersSection';

const NOW = Date.parse('2026-10-20T12:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();

const counter: CounterState = {
  name: 'migration',
  kind: 'int',
  width: 4,
  floor: '0072',
  current: '0073',
  next: '0074',
  reservations: [
    {
      id: 'r1',
      projectId: 'p1',
      counter: 'migration',
      value: '0073',
      taskId: 't1',
      taskKey: 'AWM-1',
      agent: { id: 'a1', name: 'impl-agent', staleAt: at(-1000) },
      userId: null,
      note: 'counters table',
      status: 'active',
      releaseReason: null,
      createdAt: at(-5 * 60_000),
      releasedAt: null,
    },
    {
      id: 'r0',
      projectId: 'p1',
      counter: 'migration',
      value: '0072',
      taskId: null,
      taskKey: null,
      agent: null,
      userId: null,
      note: null,
      status: 'released',
      releaseReason: 'superseded',
      createdAt: at(-9 * 60_000),
      releasedAt: at(-60_000),
    },
  ],
};
const unseeded: CounterState = {
  name: 'protocol',
  kind: 'int',
  width: 0,
  floor: null,
  current: null,
  next: null,
  reservations: [],
};
const me = (role: 'viewer' | 'member' | null) => ({
  user: role ? { id: 'u', name: 'u', role } : null,
  authRequired: false,
  canManageUsers: false,
  canInvite: false,
});

describe('CounterList', () => {
  it('shows values, reservation row, stale badge, task link and release reason', () => {
    const html = renderStatic(<CounterList counters={[counter]} projectId="p1" now={NOW} onRelease={() => {}} />);
    expect(html).toContain('0073');
    expect(html).toContain('0074');
    expect(html).toContain('impl-agent');
    expect(html).toContain('stale');
    expect(html).toContain('href="/projects/p1/tasks/t1"');
    expect(html).toContain('counters table');
    expect(html).toContain('superseded');
    expect(html).toContain('>Release<');
  });
  it('shows the floor editor only for admins', () => {
    expect(renderStatic(<CounterList counters={[counter]} projectId="p1" now={NOW} canSetFloor />)).toContain(
      'Set floor',
    );
    expect(renderStatic(<CounterList counters={[counter]} projectId="p1" now={NOW} />)).not.toContain('Set floor');
  });
  it('labels the merged and task release reasons', () => {
    const released = counter.reservations[1]!;
    const html = renderStatic(
      <CounterList
        counters={[
          {
            ...counter,
            reservations: [
              { ...released, id: 'm', releaseReason: 'merged' },
              { ...released, id: 'd', releaseReason: 'task_done' },
              { ...released, id: 'x', releaseReason: 'task_deleted' },
            ],
          },
        ]}
        projectId="p1"
        now={NOW}
      />,
    );
    expect(html).toContain('>merged<');
    expect(html).toContain('>task done<');
    expect(html).toContain('>task deleted<');
  });
  it('hides Release without onRelease', () => {
    expect(renderStatic(<CounterList counters={[counter]} projectId="p1" now={NOW} />)).not.toContain('>Release<');
  });
  it('says not seeded yet', () => {
    expect(renderStatic(<CounterList counters={[unseeded]} projectId="p1" now={NOW} />)).toContain('not seeded yet');
  });
  it('explains reserve_number when empty', () => {
    expect(renderStatic(<CounterList counters={[]} projectId="p1" now={NOW} />)).toContain('reserve_number');
  });
});

describe('CountersSection', () => {
  const seeded = [[...keys.counters('p1'), false], { counters: [counter] }] as const;
  it('shows Release for members', () => {
    const html = renderStatic(<CountersSection projectId="p1" />, { data: [seeded, [keys.me(), me('member')]] });
    expect(html).toContain('>Release<');
  });
  it('hides Release for viewers', () => {
    const html = renderStatic(<CountersSection projectId="p1" />, { data: [seeded, [keys.me(), me('viewer')]] });
    expect(html).toContain('impl-agent');
    expect(html).not.toContain('>Release<');
  });
});
