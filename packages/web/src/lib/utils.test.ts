import { describe, expect, it } from 'vitest';
import { cn } from './utils';

describe('cn', () => {
  it('joins conditional classes', () => {
    expect(cn('a', false && 'b', null, undefined, { c: true, d: false }, ['e'])).toBe('a c e');
  });

  it('knows the AWM radius tokens', () => {
    expect(cn('rounded-ctl', 'rounded-board')).toBe('rounded-board');
    expect(cn('rounded-card', 'rounded-seg')).toBe('rounded-seg');
    expect(cn('rounded-key', 'rounded-full')).toBe('rounded-full');
  });

  it('lets the later text colour win', () => {
    expect(cn('text-muted', 'text-fg')).toBe('text-fg');
  });

  it('lets the later font size win', () => {
    expect(cn('text-[13px]', 'text-xs')).toBe('text-xs');
  });

  it('lets the later padding win', () => {
    expect(cn('px-3 py-[7px]', 'px-2 py-0.5')).toBe('px-2 py-0.5');
  });

  it('lets the later background colour win', () => {
    expect(cn('bg-chip', 'bg-accent-chip')).toBe('bg-accent-chip');
  });

  it('keeps a size and a colour together', () => {
    expect(cn('text-xs', 'text-red-text')).toBe('text-xs text-red-text');
  });
});
