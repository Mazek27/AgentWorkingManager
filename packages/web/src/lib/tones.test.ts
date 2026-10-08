import { describe, expect, it } from 'vitest';
import { BADGE_TONE_CLASSES, DOT_TONE_CLASSES } from './tones';

describe('BADGE_TONE_CLASSES', () => {
  it('maps every badge tone to its token background + text', () => {
    expect(BADGE_TONE_CLASSES).toEqual({
      neutral: 'bg-chip text-fg-body',
      accent: 'bg-accent-chip text-accent-text',
      purple: 'bg-purple-chip text-purple-text',
      'purple-solid': 'bg-purple text-white',
      amber: 'bg-amber-chip text-amber-text',
      green: 'bg-green-chip text-green-text',
      red: 'bg-red-bg text-red-text',
    });
  });
});

describe('DOT_TONE_CLASSES', () => {
  it('maps every dot tone to a background class', () => {
    expect(DOT_TONE_CLASSES).toEqual({
      live: 'bg-green',
      idle: 'bg-dot-idle',
      'idle-attention': 'bg-amber',
      stale: 'bg-red',
      waiting: 'bg-purple',
      accent: 'bg-accent',
      purple: 'bg-purple',
      green: 'bg-green',
      amber: 'bg-amber',
      red: 'bg-red',
      neutral: 'bg-col-todo',
      todo: 'bg-col-todo',
      connecting: 'bg-amber animate-pulse',
      offline: 'bg-red',
    });
  });
});
