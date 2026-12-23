import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { SubtaskModelChip } from './SubtaskModelChip';

describe('SubtaskModelChip', () => {
  for (const m of ['fable', 'opus', 'sonnet', 'haiku'] as const) {
    it(`${m}: tone classes, meter, tip and aria-label`, () => {
      const html = renderStatic(<SubtaskModelChip model={m} />);
      expect(html).toContain(`bg-${m}-chip`);
      expect(html).toContain(`text-${m}-text`);
      expect(html).toContain('<svg');
      expect(html).toContain('data-tip');
      expect(html).toContain(`aria-label="Model: ${m}"`);
      expect(html).toContain('shrink-0');
    });
  }

  it('renders nothing without a model', () => {
    expect(renderStatic(<SubtaskModelChip model={null} />)).toBe('');
    expect(renderStatic(<SubtaskModelChip model={undefined} />)).toBe('');
  });
});
