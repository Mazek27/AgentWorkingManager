import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { resolveTabBarPlacement, TabBarSlot } from './TabBarSlot';

describe('TabBarSlot', () => {
  it('renders nothing without a slot element, for either placement', () => {
    expect(renderToStaticMarkup(<TabBarSlot>x</TabBarSlot>)).toBe('');
    expect(renderToStaticMarkup(<TabBarSlot placement="inline">x</TabBarSlot>)).toBe('');
    expect(renderToStaticMarkup(<TabBarSlot placement="inline-wide">x</TabBarSlot>)).toBe('');
  });

  it('puts an inline-wide slot on the tab row only from the xl breakpoint', () => {
    expect(resolveTabBarPlacement('inline-wide', true)).toBe('inline');
    expect(resolveTabBarPlacement('inline-wide', false)).toBe('below');
    expect(resolveTabBarPlacement('inline', false)).toBe('inline');
    expect(resolveTabBarPlacement('below', true)).toBe('below');
  });
});
