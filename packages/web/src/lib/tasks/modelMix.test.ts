import { describe, expect, it } from 'vitest';
import { modelMix } from '@/lib/tasks/modelMix';

describe('modelMix', () => {
  it('is empty for no subtasks', () => {
    expect(modelMix([])).toEqual([]);
  });

  it('skips null, missing and unknown models', () => {
    expect(modelMix([{ model: null }, {}, { model: 'gpt-4' }, { model: '' }])).toEqual([]);
  });

  it('counts full ids by tier', () => {
    expect(modelMix([{ model: 'claude-sonnet-4-5' }, { model: 'sonnet' }, { model: 'Claude-Opus-4' }])).toEqual([
      { model: 'opus', count: 1 },
      { model: 'sonnet', count: 2 },
    ]);
  });

  it('keeps opus, sonnet, haiku order and omits zero counts', () => {
    expect(modelMix([{ model: 'haiku' }, { model: 'sonnet' }, { model: 'haiku' }, { model: 'opus' }])).toEqual([
      { model: 'opus', count: 1 },
      { model: 'sonnet', count: 1 },
      { model: 'haiku', count: 2 },
    ]);
  });
});
