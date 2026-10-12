import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BADGE_TONE_CLASSES } from '@/lib/common/tones';
import { Badge, badgeVariants } from './Badge';

describe('Badge', () => {
  it('maps tones to token classes', () => {
    expect(BADGE_TONE_CLASSES.neutral).toBe('bg-chip text-fg-body');
    expect(BADGE_TONE_CLASSES.accent).toBe('bg-accent-chip text-accent-text');
    expect(BADGE_TONE_CLASSES.purple).toBe('bg-purple-chip text-purple-text');
    expect(BADGE_TONE_CLASSES['purple-solid']).toBe('bg-purple text-white');
    expect(BADGE_TONE_CLASSES.amber).toBe('bg-amber-chip text-amber-text');
    expect(BADGE_TONE_CLASSES.green).toBe('bg-green-chip text-green-text');
    expect(BADGE_TONE_CLASSES.red).toBe('bg-red-bg text-red-text');
    expect(badgeVariants({ tone: 'green' })).toContain('bg-green-chip text-green-text');
  });

  it('renders a pill with the tone classes; semantic = weight 600, mono = id chip', () => {
    const plain = renderToStaticMarkup(<Badge tone="amber">agent idle</Badge>);
    expect(plain).toMatch(/^<span/);
    expect(plain).toContain('rounded-full');
    expect(plain).toContain('px-2 py-px text-xs');
    expect(plain).toContain('bg-amber-chip text-amber-text');
    expect(plain).not.toContain('font-semibold');
    expect(plain).not.toContain('font-mono');

    expect(renderToStaticMarkup(<Badge tone="purple" semantic>needs input</Badge>)).toContain('font-semibold');

    const id = renderToStaticMarkup(<Badge mono>#142</Badge>);
    expect(id).toContain('font-mono');
    expect(id).toContain('text-[11px]');
    // tailwind-merge drops text-xs; leading-4 keeps its 16px line.
    expect(id).toContain('leading-4');
    expect(id).not.toMatch(/\btext-xs\b/);
    expect(id).toContain('bg-chip');
  });

  it('a className override wins (cn) and `tip` becomes a tooltip trigger', () => {
    const html = renderToStaticMarkup(
      <Badge tone="purple-solid" semantic className="px-2.5 py-0.5" tip="3 open questions">
        3
      </Badge>,
    );
    const cls = /class="([^"]*)"/.exec(html)![1]!.split(' ');
    expect(cls).toEqual(expect.arrayContaining(['px-2.5', 'py-0.5']));
    expect(cls).not.toContain('px-2');
    expect(cls).not.toContain('py-px');
    expect(html).toContain('data-tip="3 open questions"');
    expect(html).toContain('data-state="closed"');
    expect(html).not.toContain('title=');
  });
});
