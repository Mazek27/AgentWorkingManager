import { beforeEach, describe, expect, it } from 'vitest';
import { readViewPref, resetViewPrefMemory, type ViewPrefStorage, viewPrefKey, writeViewPref } from './viewPrefs';

const fake = (): ViewPrefStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
};
const throwing: ViewPrefStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('viewPrefs', () => {
  beforeEach(resetViewPrefMemory);

  it('builds awm.view.<scope>.<param> keys', () => {
    expect(viewPrefKey('agents', 'view')).toBe('awm.view.agents.view');
  });

  it('round-trips through storage, also the default value', () => {
    const s = fake();
    expect(readViewPref('agents', 'view', s)).toBeNull();
    expect(writeViewPref('agents', 'view', 'list', s)).toBe(true);
    expect(s.data.get('awm.view.agents.view')).toBe('list');
    expect(readViewPref('agents', 'view', s)).toBe('list');
  });

  it('keeps scopes apart', () => {
    const s = fake();
    writeViewPref('agents', 'view', 'tree', s);
    expect(readViewPref('graph', 'view', s)).toBeNull();
  });

  it('never throws on blocked storage and remembers in memory', () => {
    expect(readViewPref('metrics', 'range', throwing)).toBeNull();
    expect(writeViewPref('metrics', 'range', '7d', throwing)).toBe(false);
    expect(readViewPref('metrics', 'range', throwing)).toBe('7d');
  });
});
