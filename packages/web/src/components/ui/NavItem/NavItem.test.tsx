import { describe, expect, it } from 'vitest';
import { navItemVariants } from './NavItem';

const set = (s: string) => new Set(s.split(/\s+/));
const itemBase =
  'flex min-h-7 items-center justify-between gap-2 rounded-ctl px-2.5 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

describe('navItemVariants', () => {
  it('accent = the Sidebar navItemClass (active blue row)', () => {
    expect(set(navItemVariants({ active: true }))).toEqual(
      set(`${itemBase} bg-accent-bg font-semibold text-accent-text`),
    );
    expect(set(navItemVariants({ active: false }))).toEqual(set(`${itemBase} text-fg hover:bg-bg`));
  });

  it('neutral = the SettingsNav item (32px row, blue active row, no wrap)', () => {
    const base =
      'flex shrink-0 items-center justify-between gap-2 whitespace-nowrap rounded-ctl px-2.5 py-1.5 text-sm transition-colors';
    expect(set(navItemVariants({ tone: 'neutral', active: true }))).toEqual(
      set(`${base} bg-accent-bg font-semibold text-accent-text`),
    );
    expect(set(navItemVariants({ tone: 'neutral' }))).toEqual(set(`${base} text-fg-body hover:bg-bg hover:text-fg`));
  });
});
