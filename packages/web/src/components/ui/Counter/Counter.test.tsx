import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { Counter } from './Counter';

describe('Counter', () => {
  it('is a round 18px mono 700 number', () => {
    const html = renderToStaticMarkup(<Counter count={7} />);
    expect(html).toContain('h-[18px] min-w-[18px]');
    expect(html).toContain('rounded-full px-1.5');
    expect(html).toContain('font-mono text-[11px]');
    expect(html).toContain('font-bold');
    expect(html).toContain('>7<');
  });

  it('inbox is the only solid tone; purple, red, amber and neutral are tints', () => {
    expect(renderToStaticMarkup(<Counter tone="inbox" count={1} />)).toContain('bg-purple text-white');
    expect(renderToStaticMarkup(<Counter tone="purple" count={1} />)).toContain('bg-purple-chip text-purple-text');
    expect(renderToStaticMarkup(<Counter tone="red" count={1} />)).toContain('bg-red-bg text-red-text');
    expect(renderToStaticMarkup(<Counter tone="amber" count={1} />)).toContain('bg-amber-chip text-amber-text');
    const neutral = renderToStaticMarkup(<Counter count={1} />);
    expect(neutral).toContain('bg-chip text-fg-body');
    expect(neutral).not.toContain('text-white');
  });

  it('puts the tooltip in data-tip, never a title', () => {
    const html = renderStatic(<Counter tone="red" count={2} tip="2 orphaned tasks" />);
    expect(html).toContain('data-tip="2 orphaned tasks"');
    expect(html).not.toContain('title=');
  });
});
