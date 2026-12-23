import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { ModelChip } from './ModelChip';

describe('ModelChip', () => {
  for (const m of ['fable', 'opus', 'sonnet', 'haiku']) {
    it(`${m}: tinted ring chip with meter`, () => {
      const html = renderStatic(<ModelChip model={m} />);
      expect(html).toContain(`bg-${m}-chip`);
      expect(html).toContain(`text-${m}-text`);
      expect(html).toContain(`--color-${m}-ring`);
      expect(html).toContain('font-medium');
      expect(html).toContain('font-mono');
      expect(html).toContain('gap-[5px]');
      expect(html).toContain('pl-1.5');
      expect(html.indexOf('<svg')).toBeGreaterThan(-1);
      expect(html.indexOf('<svg')).toBeLessThan(html.indexOf(`>${m}<`));
    });
  }

  it('unknown model: neutral transparent ring, no meter, no font-medium', () => {
    const html = renderStatic(<ModelChip model="gpt-4o" />);
    expect(html).toContain('bg-transparent');
    expect(html).toContain('gpt-4o');
    expect(html).not.toContain('<svg');
    expect(html).not.toContain('font-medium');
  });

  it('tip produces data-tip', () => {
    expect(renderStatic(<ModelChip model="opus" tip="Opus" />)).toContain('data-tip');
  });
});
