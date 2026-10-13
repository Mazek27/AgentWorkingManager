import { describe, expect, it } from 'vitest';
import { collapsedLanesKey, readCollapsedLanes, writeCollapsedLanes, type LaneStorage } from './collapsedLanes';

const fake = (initial: Record<string, string> = {}): LaneStorage & { data: Record<string, string> } => {
  const data = { ...initial };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
};
const throwing: LaneStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('collapsed swimlanes', () => {
  it('reads none collapsed when nothing is stored', () => {
    expect(readCollapsedLanes('p1', 'agent', fake())).toEqual([]);
  });

  it('round-trips per project and grouping', () => {
    const s = fake();
    expect(writeCollapsedLanes('p1', 'agent', ['agent:a1', 'agent:none'], s)).toBe(true);
    expect(s.data['awm.collapsedLanes.p1.agent']).toBe('["agent:a1","agent:none"]');
    expect(readCollapsedLanes('p1', 'agent', s)).toEqual(['agent:a1', 'agent:none']);
    expect(readCollapsedLanes('p1', 'priority', s)).toEqual([]);
    expect(readCollapsedLanes('p2', 'agent', s)).toEqual([]);
  });

  it('ignores garbage and non-string entries', () => {
    const at = (v: string) => fake({ [collapsedLanesKey('p1', 'label')]: v });
    expect(readCollapsedLanes('p1', 'label', at('nope'))).toEqual([]);
    expect(readCollapsedLanes('p1', 'label', at('{"a":1}'))).toEqual([]);
    expect(readCollapsedLanes('p1', 'label', at('["label:x",3,null]'))).toEqual(['label:x']);
  });

  it('keeps one set per field: awm.collapsedLanes.<projectId>.field:<fieldId>', () => {
    const s = fake();
    expect(collapsedLanesKey('p1', 'field:f1')).toBe('awm.collapsedLanes.p1.field:f1');
    writeCollapsedLanes('p1', 'field:f1', ['field.f1:none'], s);
    expect(readCollapsedLanes('p1', 'field:f1', s)).toEqual(['field.f1:none']);
    expect(readCollapsedLanes('p1', 'field:f2', s)).toEqual([]);
  });

  it('survives blocked storage', () => {
    expect(readCollapsedLanes('p1', 'agent', throwing)).toEqual([]);
    expect(writeCollapsedLanes('p1', 'agent', ['agent:a1'], throwing)).toBe(false);
  });
});
