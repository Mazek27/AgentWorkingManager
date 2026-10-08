import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { segTab } from '@/lib/ui';
import { SegmentedControl, segmentedNextIndex } from './SegmentedControl';


describe('SegmentedControl', () => {
  const options = [
    { id: 'open', label: 'Open · 3' },
    { id: 'answered', label: 'Answered' },
  ] as const;

  it('is a tablist whose active tab is aria-selected and in the tab order', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl options={options} value="answered" onChange={() => {}} aria-label="Questions" />,
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Questions"');
    const tabs = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toContain('aria-selected="false"');
    expect(tabs[0]).toContain('tabindex="-1"');
    expect(tabs[1]).toContain('aria-selected="true"');
    expect(tabs[1]).toContain('tabindex="0"');
    expect(tabs[1]).toContain('role="tab"');
  });

  it('arrow keys move to the neighbour tab (wrapping), Home / End to the ends, other keys do nothing', () => {
    expect(segmentedNextIndex(0, 3, 'ArrowRight')).toBe(1);
    expect(segmentedNextIndex(2, 3, 'ArrowRight')).toBe(0);
    expect(segmentedNextIndex(0, 3, 'ArrowLeft')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'ArrowDown')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'ArrowUp')).toBe(0);
    expect(segmentedNextIndex(1, 3, 'Home')).toBe(0);
    expect(segmentedNextIndex(1, 3, 'End')).toBe(2);
    expect(segmentedNextIndex(1, 3, 'Enter')).toBeNull();
    expect(segmentedNextIndex(0, 0, 'ArrowRight')).toBeNull();
  });

  it('styles the active tab as a white surface with weight 600 and the rest as plain text', () => {
    expect(segTab(true)).toContain('bg-surface');
    expect(segTab(true)).toContain('font-semibold');
    expect(segTab(false)).not.toContain('bg-surface');
    expect(segTab(false)).toContain('text-fg-body');
  });
});
