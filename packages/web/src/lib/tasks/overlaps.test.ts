import type { Activity } from '@awm/shared';
import { describe, expect, it } from 'vitest';
import { overlapsFromActivity } from './overlaps';

const row = (type: string, payload: Record<string, unknown>) => ({ type, payload }) as unknown as Activity;

describe('overlapsFromActivity', () => {
  it('collects one entry per other task and unions its files', () => {
    const out = overlapsFromActivity([
      row('task.overlap_warned', { otherTaskId: 'b', otherKey: 'AWM-2', files: ['y.ts', 'x.ts'] }),
      row('task.status_changed', {}),
      row('task.overlap_warned', { otherTaskId: 'b', otherKey: 'AWM-2', files: ['z.ts', 'x.ts'] }),
      row('task.overlap_warned', { otherTaskId: 'c', files: ['q.ts'] }),
    ]);
    expect(out).toEqual([
      { otherTaskId: 'b', otherKey: 'AWM-2', files: ['x.ts', 'y.ts', 'z.ts'] },
      { otherTaskId: 'c', otherKey: 'c', files: ['q.ts'] },
    ]);
  });

  it('is empty without warnings', () => {
    expect(overlapsFromActivity([row('task.created', {})])).toEqual([]);
  });
});
