import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TabBarSlot } from './TabBarSlot';

describe('TabBarSlot', () => {
  it('renders nothing without a slot element, for either placement', () => {
    expect(renderToStaticMarkup(<TabBarSlot>x</TabBarSlot>)).toBe('');
    expect(renderToStaticMarkup(<TabBarSlot placement="inline">x</TabBarSlot>)).toBe('');
  });
});
