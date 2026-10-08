import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { chipTone } from '@/lib/ui';
import { Chip } from './Chip';


describe('Chip', () => {
  it('maps tones to token classes', () => {
    expect(chipTone('neutral')).toBe('bg-chip text-fg-body');
    expect(chipTone('accent')).toBe('bg-accent-chip text-accent-text');
    expect(chipTone('purple')).toBe('bg-purple-chip text-purple-text');
    expect(chipTone('purple-solid')).toBe('bg-purple text-white');
    expect(chipTone('amber')).toBe('bg-amber-chip text-amber-text');
    expect(chipTone('green')).toBe('bg-green-chip text-green-text');
    expect(chipTone('red')).toBe('bg-red-bg text-red-text');
  });

  it('renders a pill with the tone classes; semantic = weight 600, mono = id chip', () => {
    const plain = renderToStaticMarkup(<Chip tone="amber">agent idle</Chip>);
    expect(plain).toContain('rounded-full');
    expect(plain).toContain('bg-amber-chip text-amber-text');
    expect(plain).not.toContain('font-semibold');
    expect(plain).not.toContain('font-mono');

    const semantic = renderToStaticMarkup(
      <Chip tone="purple" semantic>
        needs input
      </Chip>,
    );
    expect(semantic).toContain('font-semibold');

    const id = renderToStaticMarkup(<Chip mono>#142</Chip>);
    expect(id).toContain('font-mono');
    expect(id).toContain('text-[11px]');
    expect(id).toContain('bg-chip');
  });
});
