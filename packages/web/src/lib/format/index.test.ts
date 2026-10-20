import { describe, expect, it } from 'vitest';
import * as format from './index';

describe('lib/format barrel', () => {
  it('re-exports the time, duration and text formatters', () => {
    for (const name of [
      'timeAgo',
      'shortAgo',
      'compactAgo',
      'formatClock',
      'formatDuration',
      'splitLines',
      'countLabel',
    ]) {
      expect(typeof (format as Record<string, unknown>)[name]).toBe('function');
    }
  });
});
