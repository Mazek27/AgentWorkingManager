import { describe, expect, it } from 'vitest';
import { renderStatic } from '@/test/renderStatic';
import { OverlapChipList } from './OverlapChips';

describe('OverlapChipList', () => {
  it('renders an amber chip linking to the other task with the files in the tooltip', () => {
    const html = renderStatic(<OverlapChipList projectId="p1" overlaps={[{ otherTaskId: 't2', otherKey: 'AWM-2' }]} />);
    expect(html).toContain('Overlap: AWM-2');
    expect(html).toContain('/tasks/t2');
    expect(html).toContain('bg-amber-chip');
  });

  it('renders no link inside a card', () => {
    const html = renderStatic(
      <OverlapChipList projectId="p1" overlaps={[{ otherTaskId: 't2', otherKey: 'AWM-2' }]} link={false} />,
    );
    expect(html).toContain('Overlap: AWM-2');
    expect(html).not.toContain('<a');
  });

  it('renders nothing without overlaps', () => {
    expect(renderStatic(<OverlapChipList projectId="p1" overlaps={[]} />)).toBe('');
  });
});
