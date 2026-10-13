import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { MilestoneChip } from './MilestoneChip';

describe('MilestoneChip', () => {
  it('renders a neutral Meta chip with a flag icon, name and tooltip', () => {
    const html = renderStatic(<MilestoneChip name="v1.0" />);
    expect(html).toContain('>v1.0<');
    expect(html).toContain('<svg');
    expect(html).toContain('data-tip="Milestone: v1.0"');
    expect(html).toContain('max-w-[10rem]');
    expect(html).toContain('truncate');
  });

  it('is the quietest family: no semantic weight, ring or solid fill', () => {
    const html = renderStatic(<MilestoneChip name="v1.0" />);
    expect(html).not.toContain('font-semibold');
    expect(html).not.toContain('shadow-');
    expect(html).not.toContain('ring');
  });
});
