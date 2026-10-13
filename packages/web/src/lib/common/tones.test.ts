import { describe, expect, it } from 'vitest';
import { BADGE_RING_CLASSES, BADGE_SOLID_CLASSES, BADGE_TONE_CLASSES, DOT_TONE_CLASSES } from './tones';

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
      opus: 'bg-opus-chip text-opus-text',
      sonnet: 'bg-sonnet-chip text-sonnet-text',
      haiku: 'bg-haiku-chip text-haiku-text',
    });
  });
});

describe('BADGE_RING_CLASSES', () => {
  it('maps every badge tone to an inset 1px ring', () => {
    const ring = (v: string) => `shadow-[inset_0_0_0_1px_var(--color-${v})]`;
    expect(BADGE_RING_CLASSES).toEqual({
      neutral: ring('line-input'),
      accent: ring('accent-glow'),
      purple: ring('purple-border'),
      'purple-solid': ring('purple-border'),
      amber: ring('amber-ring'),
      green: ring('line-input'),
      red: ring('red-border'),
      opus: ring('opus-ring'),
      sonnet: ring('sonnet-ring'),
      haiku: ring('haiku-ring'),
    });
  });
});

describe('BADGE_SOLID_CLASSES', () => {
  it('maps the solid-capable tones to a filled background + white text', () => {
    expect(BADGE_SOLID_CLASSES).toEqual({
      red: 'bg-red text-white',
      purple: 'bg-purple text-white',
      accent: 'bg-accent text-white',
      amber: 'bg-amber text-white',
      green: 'bg-green text-white',
      neutral: 'bg-col-todo text-white',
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
